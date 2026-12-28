import AVFoundation
import AVKit
import AppKit
import ImageIO
import SupervisorChannelsKit
import SwiftUI

/// An inline visual attached to an assistant message, parsed from Markdown
/// `![alt](url)`, or rendered on a Needs You decision card.
struct InlineVisualItem: Identifiable, Hashable, Codable, Sendable {
  struct VideoPlaybackTarget: Equatable, Sendable {
    let url: URL
    let bearerToken: String?
    let externalPreviewURL: URL?
  }

  let id: String
  let url: String
  let label: String?
  let kind: String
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
    let cleanedLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedLabel = (cleanedLabel?.isEmpty == false) ? cleanedLabel : nil
    let cleanedKind = kind?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let resolvedKind = (cleanedKind?.isEmpty == false)
      ? cleanedKind!
      : Self.inferKind(label: resolvedLabel, url: trimmedURL)
    let cleanedPair = pairGroupId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanedMime = mimeType?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanedMediaType = mediaType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let cleanedTailscale = tailscaleUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanedPreview = previewUrl?.trimmingCharacters(in: .whitespacesAndNewlines)

    self.id = trimmedID.isEmpty ? trimmedURL : trimmedID
    self.url = trimmedURL
    self.label = resolvedLabel
    self.kind = resolvedKind
    self.pairGroupId = (cleanedPair?.isEmpty == false) ? cleanedPair : nil
    self.mimeType = (cleanedMime?.isEmpty == false) ? cleanedMime : nil
    self.mediaType = (cleanedMediaType?.isEmpty == false) ? cleanedMediaType : nil
    self.tailscaleUrl = (cleanedTailscale?.isEmpty == false) ? cleanedTailscale : nil
    self.previewUrl = (cleanedPreview?.isEmpty == false) ? cleanedPreview : nil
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
      throw DecodingError.dataCorruptedError(forKey: .url, in: c, debugDescription: "InlineVisualItem missing url")
    }
    let rawID = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
    let rawLabel = try? c.decodeIfPresent(String.self, forKey: .label)
    let rawKind = try? c.decodeIfPresent(String.self, forKey: .kind)
    let rawPair = try? c.decodeIfPresent(String.self, forKey: .pairGroupId)
    let rawMime = try? c.decodeIfPresent(String.self, forKey: .mimeType)
    let rawMediaType = try? c.decodeIfPresent(String.self, forKey: .mediaType)
    self.init(
      id: rawID,
      url: rawURL,
      label: rawLabel,
      kind: rawKind,
      pairGroupId: rawPair,
      mimeType: rawMime,
      mediaType: rawMediaType,
      tailscaleUrl: decodedTailscale,
      previewUrl: decodedPreview
    )
  }

  var resolvedMediaType: String {
    if let explicit = mediaType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       explicit == "image" || explicit == "video" || explicit == "html" {
      return explicit
    }
    if let mime = mimeType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
      if mime.hasPrefix("video/") { return "video" }
      if mime.hasPrefix("text/html") { return "html" }
      if mime.hasPrefix("image/") { return "image" }
    }
    let lowerKind = normalizedKind
    if lowerKind == "video" { return "video" }
    if lowerKind == "html" { return "html" }

    for raw in [previewUrl, tailscaleUrl, url].compactMap({ $0 }) {
      let pathOnly = raw.split(separator: "?", maxSplits: 1).first.map(String.init) ?? raw
      let ext = URL(fileURLWithPath: pathOnly).pathExtension.lowercased()
      if ["mp4", "mov", "webm", "m4v"].contains(ext) { return "video" }
      if ["html", "htm"].contains(ext) { return "html" }
    }
    return "image"
  }

  /// Resolves relative `/api/media/...` paths via `auth.resolveURL(...)` BEFORE checking
  /// `TailscaleURLPolicy.isAllowedPreviewURL(...)`, preferring `previewUrl` -> `tailscaleUrl` -> `url`.
  func resolvedPreviewURL(auth: HubMediaAuthContext) -> URL? {
    for raw in [previewUrl, tailscaleUrl, url].compactMap({ $0?.trimmingCharacters(in: .whitespacesAndNewlines) }) where !raw.isEmpty {
      if let resolved = auth.resolveURL(raw), TailscaleURLPolicy.isAllowedPreviewURL(resolved) {
        return resolved
      }
    }
    return nil
  }

  /// Resolves video playback preferring `previewUrl` (`?mt=<hmac>`) directly without Bearer
  /// header injection, falling back to `tailscaleUrl ?? url` + Bearer header only when `previewUrl` is nil.
  func resolvedVideoPlayback(auth: HubMediaAuthContext) -> VideoPlaybackTarget? {
    let externalURL = resolvedPreviewURL(auth: auth)
    if let rawPreview = previewUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
       !rawPreview.isEmpty,
       let resolved = auth.resolveURL(rawPreview) {
      if TailscaleURLPolicy.isAllowedPreviewURL(resolved) || auth.shouldAttachAuth(to: resolved) {
        return VideoPlaybackTarget(
          url: resolved,
          bearerToken: nil,
          externalPreviewURL: externalURL
        )
      }
    }
    for raw in [tailscaleUrl, url].compactMap({ $0?.trimmingCharacters(in: .whitespacesAndNewlines) }) where !raw.isEmpty {
      guard let resolved = auth.resolveURL(raw) else { continue }
      let hasScopedToken = URLComponents(url: resolved, resolvingAgainstBaseURL: false)?
        .queryItems?
        .contains(where: { $0.name == "mt" && !($0.value?.isEmpty ?? true) }) ?? false
      let needsBearer = !hasScopedToken && auth.shouldAttachAuth(to: resolved)
      if TailscaleURLPolicy.isAllowedPreviewURL(resolved) || needsBearer {
        return VideoPlaybackTarget(
          url: resolved,
          bearerToken: needsBearer ? auth.bearerToken : nil,
          externalPreviewURL: externalURL
        )
      }
    }
    return nil
  }

  var deduplicationURLKeys: Set<String> {
    Set([url, previewUrl, tailscaleUrl]
      .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty })
  }

  var normalizedKind: String {
    kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }

  var badgeText: String {
    switch resolvedMediaType {
    case "video": return "VIDEO"
    case "html": return "HTML"
    default:
      switch normalizedKind {
      case "before": return "BEFORE"
      case "after": return "AFTER"
      case "diff": return "DIFF"
      case "asset": return "ASSET"
      default: return "SCREENSHOT"
      }
    }
  }

  var normalizedURLKey: String {
    url.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// Infers visual kind (`before`, `after`, `diff`, `screenshot`) from alt text or URL.
  static func inferKind(label: String?, url: String) -> String {
    let lowerLabel = (label ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if matchesWord(lowerLabel, word: "before") { return "before" }
    if matchesWord(lowerLabel, word: "after") { return "after" }
    if matchesWord(lowerLabel, word: "diff") { return "diff" }

    let lowerURL = url.lowercased()
    if lowerURL.contains("before") && !lowerURL.contains("after") { return "before" }
    if lowerURL.contains("after") && !lowerURL.contains("before") { return "after" }
    if lowerURL.contains("diff") { return "diff" }
    return "screenshot"
  }

  private static func matchesWord(_ text: String, word: String) -> Bool {
    guard !text.isEmpty else { return false }
    if text == word || text.hasPrefix("\(word):") || text.hasPrefix("\(word) ") || text.hasPrefix("\(word)-") || text.hasPrefix("\(word)_") {
      return true
    }
    return text.range(of: #"\b\#(word)\b"#, options: .regularExpression) != nil
  }

  /// Pairs consecutive `before` + `after` items that do not yet share a `pairGroupId`.
  static func pairConsecutive(_ items: [InlineVisualItem]) -> [InlineVisualItem] {
    guard items.count >= 2 else { return items }
    var out: [InlineVisualItem] = []
    out.reserveCapacity(items.count)
    var idx = 0
    var pairCounter = 0
    while idx < items.count {
      let current = items[idx]
      if idx + 1 < items.count {
        let next = items[idx + 1]
        let curKind = current.normalizedKind
        let nextKind = next.normalizedKind
        let canPair = current.resolvedMediaType == "image"
          && next.resolvedMediaType == "image"
          && current.pairGroupId == nil
          && next.pairGroupId == nil
          && ((curKind == "before" && nextKind == "after") || (curKind == "after" && nextKind == "before"))
        if canPair {
          pairCounter += 1
          let groupId = "pair_\(pairCounter)"
          let first = InlineVisualItem(
            id: current.id,
            url: current.url,
            label: current.label,
            kind: current.kind,
            pairGroupId: groupId,
            mimeType: current.mimeType,
            mediaType: current.mediaType,
            tailscaleUrl: current.tailscaleUrl,
            previewUrl: current.previewUrl
          )
          let second = InlineVisualItem(
            id: next.id,
            url: next.url,
            label: next.label,
            kind: next.kind,
            pairGroupId: groupId,
            mimeType: next.mimeType,
            mediaType: next.mediaType,
            tailscaleUrl: next.tailscaleUrl,
            previewUrl: next.previewUrl
          )
          if curKind == "before" {
            out.append(first)
            out.append(second)
          } else {
            out.append(second)
            out.append(first)
          }
          idx += 2
          continue
        }
      }
      out.append(current)
      idx += 1
    }
    return out
  }
}

/// Active Hub base URL + bearer token injected via SwiftUI `@Environment(\.hubMediaAuth)`.
/// Only attaches `Authorization: Bearer <token>` when the resolved URL targets
/// the active Hub host so tokens are never leaked to external URLs.
struct HubMediaAuthContext: Equatable, Sendable {
  let baseURL: URL?
  let bearerToken: String?

  static let empty = HubMediaAuthContext(baseURL: nil, bearerToken: nil)

  init(baseURL: URL?, bearerToken: String?) {
    self.baseURL = baseURL
    let trimmed = bearerToken?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.bearerToken = (trimmed?.isEmpty == false) ? trimmed : nil
  }

  /// Resolves relative Hub paths (e.g. `/api/media/med_...`) against `baseURL`,
  /// or parses absolute `http://` / `https://` URLs directly.
  func resolveURL(_ raw: String) -> URL? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if trimmed.hasPrefix("/") {
      guard let baseURL else { return nil }
      return URL(string: trimmed, relativeTo: baseURL)?.absoluteURL
    }
    guard let parsed = URL(string: trimmed),
          let scheme = parsed.scheme?.lowercased(),
          scheme == "https" || scheme == "http",
          parsed.host != nil else {
      return nil
    }
    return parsed
  }

  /// True ONLY when the resolved URL matches the active Hub's scheme, host, and port.
  func shouldAttachAuth(to url: URL) -> Bool {
    guard bearerToken != nil, let baseURL else { return false }
    guard let urlHost = url.host?.lowercased(),
          let baseHost = baseURL.host?.lowercased(),
          urlHost == baseHost else {
      return false
    }
    guard url.scheme?.lowercased() == baseURL.scheme?.lowercased() else {
      return false
    }
    return Self.effectivePort(for: url) == Self.effectivePort(for: baseURL)
  }

  func isExternalURL(_ raw: String) -> Bool {
    guard let resolved = resolveURL(raw) else { return false }
    guard let baseURL,
          let resolvedHost = resolved.host?.lowercased(),
          let baseHost = baseURL.host?.lowercased() else {
      return !raw.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
    }
    if resolvedHost != baseHost { return true }
    return Self.effectivePort(for: resolved) != Self.effectivePort(for: baseURL)
  }

  func authorizedRequest(for raw: String) -> URLRequest? {
    guard let url = resolveURL(raw) else { return nil }
    var req = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 25)
    req.httpMethod = "GET"
    if shouldAttachAuth(to: url), let token = bearerToken {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      req.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
    }
    return req
  }

  private static func effectivePort(for url: URL) -> Int {
    if let port = url.port { return port }
    return url.scheme?.lowercased() == "https" ? 443 : 80
  }
}

private struct HubMediaAuthContextKey: EnvironmentKey {
  static let defaultValue: HubMediaAuthContext = .empty
}

extension EnvironmentValues {
  var hubMediaAuth: HubMediaAuthContext {
    get { self[HubMediaAuthContextKey.self] }
    set { self[HubMediaAuthContextKey.self] = newValue }
  }
}

/// Shared `NSCache`-backed loader for Hub-authenticated and external images.
@MainActor
final class HubImageLoader {
  static let shared = HubImageLoader()

  private let cache: NSCache<NSString, NSImage> = {
    let c = NSCache<NSString, NSImage>()
    c.countLimit = 120
    c.totalCostLimit = 80 * 1024 * 1024
    return c
  }()

  private var inFlight: [String: Task<(NSImage, Int)?, Never>] = [:]
  private let session: URLSession

  init(session: URLSession = .shared) {
    self.session = session
  }

  func cacheKey(for rawURL: String, auth: HubMediaAuthContext) -> String? {
    guard let url = auth.resolveURL(rawURL) else { return nil }
    let suffix = auth.shouldAttachAuth(to: url) ? "|auth" : "|pub"
    return url.absoluteString + suffix
  }

  func cachedImage(for rawURL: String, auth: HubMediaAuthContext) -> NSImage? {
    guard let key = cacheKey(for: rawURL, auth: auth) else { return nil }
    return cache.object(forKey: key as NSString)
  }

  func load(rawURL: String, auth: HubMediaAuthContext) async -> NSImage? {
    guard let request = auth.authorizedRequest(for: rawURL),
          let key = cacheKey(for: rawURL, auth: auth) else {
      return nil
    }
    if let cached = cache.object(forKey: key as NSString) {
      return cached
    }
    if let existing = inFlight[key] {
      return await existing.value?.0
    }

    let urlSession = self.session
    // Decode image off the main actor so scrolling/jumping past inline
    // screenshots never stalls the UI thread.
    let task = Task.detached(priority: .userInitiated) { () -> (NSImage, Int)? in
      do {
        let (data, response) = try await urlSession.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode),
              !data.isEmpty else {
          return nil
        }
        // Decode & downsample off the main actor via ImageIO so 4K/5K screenshots
        // never decompress lazily on the main thread during scroll commits.
        if let source = CGImageSourceCreateWithData(data as CFData, nil) {
          let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 1600
          ]
          if let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
            let nsImage = NSImage(cgImage: cgImage, size: NSSize(width: cgImage.width, height: cgImage.height))
            let cost = max(1, cgImage.bytesPerRow * cgImage.height)
            return (nsImage, cost)
          }
        }
        guard let fallback = NSImage(data: data) else { return nil }
        let cost = Int(max(1, fallback.size.width * fallback.size.height * 4))
        return (fallback, cost)
      } catch {
        return nil
      }
    }
    inFlight[key] = task
    let result = await task.value
    inFlight.removeValue(forKey: key)
    if let (image, cost) = result {
      cache.setObject(image, forKey: key as NSString, cost: cost)
      return image
    }
    return nil
  }
}

/// Loads a Hub-authenticated `/api/media/...` image or external `https://` image
/// asynchronously with placeholder, error fallback, and smooth fade-in.
struct AuthenticatedHubImage: View {
  let rawURL: String
  var contentMode: ContentMode = .fit
  var showExternalFallbackLink: Bool = true
  var placeholderMinHeight: CGFloat = 110

  @Environment(\.hubMediaAuth) private var hubMediaAuth
  @State private var image: NSImage? = nil
  @State private var didFail: Bool = false
  @State private var isLoading: Bool = false

  private var taskKey: String {
    "\(rawURL)|\(hubMediaAuth.baseURL?.absoluteString ?? "")|\(hubMediaAuth.bearerToken != nil)"
  }

  var body: some View {
    Group {
      if let image {
        Image(nsImage: image)
          .resizable()
          .aspectRatio(contentMode: contentMode)
          .transition(.opacity.animation(.easeOut(duration: 0.18)))
      } else if didFail {
        VStack(spacing: 6) {
          Image(systemName: "photo")
            .font(.system(size: 18))
            .foregroundStyle(WorkspaceTheme.muted)
          Text("Unable to load visual")
            .font(WorkspaceTheme.Typography.caption)
            .foregroundStyle(WorkspaceTheme.muted)
          if showExternalFallbackLink,
             hubMediaAuth.isExternalURL(rawURL),
             let externalURL = hubMediaAuth.resolveURL(rawURL) {
            Link("Open link", destination: externalURL)
              .font(WorkspaceTheme.Typography.caption.weight(.medium))
              .foregroundStyle(WorkspaceTheme.live)
          }
        }
        .frame(maxWidth: .infinity, minHeight: placeholderMinHeight)
        .background(WorkspaceTheme.surfaceFill)
      } else {
        ZStack {
          WorkspaceTheme.surfaceFill
          ProgressView()
            .controlSize(.small)
        }
        .frame(maxWidth: .infinity, minHeight: placeholderMinHeight)
      }
    }
    .task(id: taskKey) {
      if let cached = HubImageLoader.shared.cachedImage(for: rawURL, auth: hubMediaAuth) {
        self.image = cached
        self.didFail = false
        self.isLoading = false
        return
      }
      self.isLoading = true
      self.didFail = false
      let loaded = await HubImageLoader.shared.load(rawURL: rawURL, auth: hubMediaAuth)
      guard !Task.isCancelled else { return }
      self.isLoading = false
      if let loaded {
        withAnimation(.easeOut(duration: 0.18)) {
          self.image = loaded
        }
      } else {
        self.didFail = true
      }
    }
  }
}

/// Renders single screenshots, side-by-side Before/After comparison pairs,
/// and multi-image galleries with a full-resolution zoomable Lightbox sheet.
struct InlineVisualGalleryView: View {
  let items: [InlineVisualItem]
  var compact: Bool = false

  @Environment(\.hubMediaAuth) private var hubMediaAuth
  @State private var lightboxItem: InlineVisualItem? = nil
  @State private var videoItem: InlineVisualItem? = nil

  private enum DisplayChunk: Identifiable {
    case pair(id: String, before: InlineVisualItem, after: InlineVisualItem)
    case single(InlineVisualItem)
    case grid(id: String, items: [InlineVisualItem])

    var id: String {
      switch self {
      case let .pair(id, _, _): return "pair:\(id)"
      case let .single(item): return "single:\(item.id)"
      case let .grid(id, _): return "grid:\(id)"
      }
    }
  }

  private var displayChunks: [DisplayChunk] {
    let normalized = InlineVisualItem.pairConsecutive(items)
    var consumedIDs: Set<String> = []
    var chunks: [DisplayChunk] = []
    var pendingUnpaired: [InlineVisualItem] = []

    func flushUnpaired() {
      guard !pendingUnpaired.isEmpty else { return }
      if pendingUnpaired.count == 1 {
        chunks.append(.single(pendingUnpaired[0]))
      } else {
        let key = pendingUnpaired.map(\.id).joined(separator: "|")
        chunks.append(.grid(id: key, items: pendingUnpaired))
      }
      pendingUnpaired.removeAll()
    }

    for item in normalized {
      if consumedIDs.contains(item.id) { continue }
      if item.resolvedMediaType == "image", let groupId = item.pairGroupId {
        let siblings = normalized.filter {
          $0.resolvedMediaType == "image" && $0.pairGroupId == groupId && !consumedIDs.contains($0.id)
        }
        if let before = siblings.first(where: { $0.normalizedKind == "before" }),
           let after = siblings.first(where: { $0.normalizedKind == "after" && $0.id != before.id }) {
          flushUnpaired()
          consumedIDs.insert(before.id)
          consumedIDs.insert(after.id)
          chunks.append(.pair(id: groupId, before: before, after: after))
          continue
        }
      }
      consumedIDs.insert(item.id)
      pendingUnpaired.append(item)
    }
    flushUnpaired()
    return chunks
  }

  var body: some View {
    VStack(alignment: .leading, spacing: compact ? 6 : 10) {
      if compact {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 8) {
            ForEach(InlineVisualItem.pairConsecutive(items)) { item in
              compactTile(item)
            }
          }
        }
      } else {
        ForEach(displayChunks) { chunk in
          switch chunk {
          case let .pair(_, before, after):
            BeforeAfterComparisonView(
              before: before,
              after: after,
              maxHeight: 260,
              onTapItem: { lightboxItem = $0 }
            )
          case let .single(item):
            visualCard(item, maxImageHeight: 360, showKindBadge: item.normalizedKind != "screenshot")
          case let .grid(_, gridItems):
            LazyVGrid(
              columns: [GridItem(.adaptive(minimum: 220), spacing: 10)],
              alignment: .leading,
              spacing: 10
            ) {
              ForEach(gridItems) { item in
                visualCard(item, maxImageHeight: 220, showKindBadge: item.normalizedKind != "screenshot")
              }
            }
          }
        }
      }
    }
    .sheet(item: $lightboxItem) { item in
      InlineVisualLightboxSheet(item: item)
        .environment(\.hubMediaAuth, hubMediaAuth)
    }
    .sheet(item: $videoItem) { item in
      InlineVisualVideoPlayerSheet(item: item)
        .environment(\.hubMediaAuth, hubMediaAuth)
    }
  }

  private func badgeBackground(for item: InlineVisualItem) -> Color {
    switch item.normalizedKind {
    case "after":
      return WorkspaceTheme.live
    case "diff":
      return WorkspaceTheme.caution
    default:
      return Color.black.opacity(0.72)
    }
  }

  private func badgeForeground(for item: InlineVisualItem) -> Color {
    switch item.normalizedKind {
    case "after":
      return WorkspaceTheme.accentForeground
    default:
      return .white
    }
  }

  @ViewBuilder
  private func visualCard(_ item: InlineVisualItem, maxImageHeight: CGFloat, showKindBadge: Bool) -> some View {
    switch item.resolvedMediaType {
    case "video":
      videoCard(item, maxHeight: maxImageHeight)
    case "html":
      htmlCard(item)
    default:
      imageVisualCard(item, maxImageHeight: maxImageHeight, showKindBadge: showKindBadge)
    }
  }

  private func imageVisualCard(_ item: InlineVisualItem, maxImageHeight: CGFloat, showKindBadge: Bool) -> some View {
    Button {
      lightboxItem = item
    } label: {
      VStack(alignment: .leading, spacing: 0) {
        ZStack(alignment: .topLeading) {
          AuthenticatedHubImage(
            rawURL: item.url,
            contentMode: .fit,
            showExternalFallbackLink: false,
            placeholderMinHeight: min(140, maxImageHeight)
          )
          .frame(maxWidth: .infinity, maxHeight: maxImageHeight)
          .background(WorkspaceTheme.surfaceFill)
          .clipped()

          if showKindBadge {
            Text(item.badgeText)
              .font(.system(size: 10, weight: .bold))
              .tracking(0.4)
              .foregroundStyle(badgeForeground(for: item))
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .background(badgeBackground(for: item), in: Capsule())
              .padding(8)
          }
        }

        if let caption = item.label, !caption.isEmpty {
          HStack(spacing: 6) {
            Text(caption)
              .font(WorkspaceTheme.Typography.caption)
              .foregroundStyle(WorkspaceTheme.inkSecondary)
              .lineLimit(2)
              .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "arrow.up.left.and.arrow.down.right")
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(WorkspaceTheme.muted)
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .background(WorkspaceTheme.surface)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(WorkspaceTheme.edgeStrong, lineWidth: 0.75)
      )
      .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
    .buttonStyle(.plain)
    .help(item.label ?? "Click to view full resolution")
  }

  @ViewBuilder
  private func videoCard(_ item: InlineVisualItem, maxHeight: CGFloat) -> some View {
    let previewURL = item.resolvedPreviewURL(auth: hubMediaAuth)
    VStack(alignment: .leading, spacing: 0) {
      Button {
        videoItem = item
      } label: {
        ZStack {
          RoundedRectangle(cornerRadius: 0)
            .fill(Color.black.opacity(0.84))
            .frame(maxWidth: .infinity, minHeight: min(160, maxHeight), maxHeight: min(200, maxHeight))
          VStack(spacing: 6) {
            Image(systemName: "play.circle.fill")
              .font(.system(size: 32))
              .foregroundStyle(.white)
            Text(item.label ?? "Play Video")
              .font(WorkspaceTheme.Typography.caption.weight(.medium))
              .foregroundStyle(.white.opacity(0.92))
              .lineLimit(2)
              .padding(.horizontal, 12)
          }
        }
        .overlay(alignment: .topLeading) {
          Text("VIDEO")
            .font(.system(size: 10, weight: .bold))
            .tracking(0.4)
            .foregroundStyle(WorkspaceTheme.accentForeground)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(WorkspaceTheme.live, in: Capsule())
            .padding(8)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .help(item.label ?? "Play Video")

      HStack(spacing: 8) {
        Text(item.label ?? "Video recording")
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(WorkspaceTheme.inkSecondary)
          .lineLimit(2)
          .frame(maxWidth: .infinity, alignment: .leading)
        if let previewURL {
          Link("Play Video over Tailscale ↗", destination: previewURL)
            .font(.caption.weight(.semibold))
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)
      .background(WorkspaceTheme.surface)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(WorkspaceTheme.edgeStrong, lineWidth: 0.75)
    )
  }

  @ViewBuilder
  private func htmlCard(_ item: InlineVisualItem) -> some View {
    let previewURL = item.resolvedPreviewURL(auth: hubMediaAuth)
    HStack(spacing: 10) {
      Image(systemName: "doc.richtext")
        .font(.system(size: 16, weight: .semibold))
        .foregroundStyle(Color.blue)
        .frame(width: 32, height: 32)
        .background(Color.blue.opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))

      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text("HTML")
            .font(.system(size: 9.5, weight: .bold))
            .tracking(0.4)
            .foregroundStyle(.white)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Color.blue.opacity(0.85), in: Capsule())
          Text(item.label ?? "Interactive HTML preview")
            .font(WorkspaceTheme.Typography.secondary.weight(.medium))
            .foregroundStyle(WorkspaceTheme.ink)
            .lineLimit(2)
        }
        Text("HTML artifact")
          .font(.caption2)
          .foregroundStyle(WorkspaceTheme.muted)
      }

      Spacer(minLength: 6)

      if let previewURL {
        Link("Open Preview over Tailscale ↗", destination: previewURL)
          .font(.caption.weight(.semibold))
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(WorkspaceTheme.surfaceFill.opacity(0.6), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(WorkspaceTheme.edgeStrong, lineWidth: 0.75)
    )
  }

  @ViewBuilder
  private func compactTile(_ item: InlineVisualItem) -> some View {
    switch item.resolvedMediaType {
    case "video":
      Button {
        videoItem = item
      } label: {
        ZStack {
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .fill(Color.black.opacity(0.84))
          VStack(spacing: 3) {
            Image(systemName: "play.circle.fill")
              .font(.system(size: 18))
              .foregroundStyle(.white)
            Text(item.label ?? "Video")
              .font(.system(size: 9, weight: .medium))
              .foregroundStyle(.white.opacity(0.9))
              .lineLimit(1)
              .padding(.horizontal, 4)
          }
        }
        .overlay(alignment: .topLeading) {
          Text("VIDEO")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(WorkspaceTheme.accentForeground)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(WorkspaceTheme.live, in: Capsule())
            .padding(4)
        }
        .frame(width: 108, height: 64)
        .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .strokeBorder(WorkspaceTheme.edgeStrong, lineWidth: 0.75)
        )
      }
      .buttonStyle(.plain)
      .help(item.label ?? "Play Video")

    case "html":
      let previewURL = item.resolvedPreviewURL(auth: hubMediaAuth)
      let tileBody = ZStack {
        RoundedRectangle(cornerRadius: 7, style: .continuous)
          .fill(WorkspaceTheme.surfaceFill)
        VStack(spacing: 3) {
          Image(systemName: "doc.richtext")
            .font(.system(size: 16))
            .foregroundStyle(Color.blue)
          Text(item.label ?? "HTML Preview")
            .font(.system(size: 9, weight: .medium))
            .foregroundStyle(WorkspaceTheme.ink)
            .lineLimit(1)
            .padding(.horizontal, 4)
        }
      }
      .overlay(alignment: .topLeading) {
        Text("HTML")
          .font(.system(size: 9, weight: .bold))
          .foregroundStyle(.white)
          .padding(.horizontal, 5)
          .padding(.vertical, 2)
          .background(Color.blue.opacity(0.85), in: Capsule())
          .padding(4)
      }
      .frame(width: 108, height: 64)
      .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 7, style: .continuous)
          .strokeBorder(WorkspaceTheme.edgeStrong, lineWidth: 0.75)
      )

      if let previewURL {
        Link(destination: previewURL) {
          tileBody
        }
        .help("Open Preview over Tailscale")
      } else {
        tileBody
      }

    default:
      Button {
        lightboxItem = item
      } label: {
        ZStack(alignment: .topLeading) {
          AuthenticatedHubImage(
            rawURL: item.url,
            contentMode: .fill,
            showExternalFallbackLink: false,
            placeholderMinHeight: 62
          )
          .frame(width: 108, height: 64)
          .clipped()

          Text(item.badgeText)
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(badgeForeground(for: item))
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(badgeBackground(for: item), in: Capsule())
            .padding(4)
        }
        .frame(width: 108, height: 64)
        .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .strokeBorder(WorkspaceTheme.edgeStrong, lineWidth: 0.75)
        )
      }
      .buttonStyle(.plain)
      .help(item.label ?? item.badgeText)
    }
  }
}

private struct InlineVisualVideoPlayerSheet: View {
  let item: InlineVisualItem
  @Environment(\.dismiss) private var dismiss
  @Environment(\.hubMediaAuth) private var hubMediaAuth
  @State private var player: AVPlayer? = nil

  var body: some View {
    let playback = item.resolvedVideoPlayback(auth: hubMediaAuth)
    VStack(spacing: 12) {
      HStack {
        Text(item.label ?? "Video Preview")
          .font(.headline)
        Spacer()
        if let externalURL = playback?.externalPreviewURL {
          Link("Play Video over Tailscale ↗", destination: externalURL)
            .font(.caption.weight(.semibold))
        }
        Button("Close") { dismiss() }
          .keyboardShortcut(.cancelAction)
      }

      if let player {
        VideoPlayer(player: player)
          .frame(minWidth: 520, minHeight: 320)
          .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
      } else {
        VStack(spacing: 8) {
          Image(systemName: "video.slash")
            .font(.title2)
            .foregroundStyle(WorkspaceTheme.muted)
          Text("Unable to resolve a playable Tailscale or Hub video URL.")
            .font(.caption)
            .foregroundStyle(WorkspaceTheme.muted)
        }
        .frame(minWidth: 420, minHeight: 240)
      }
    }
    .padding(16)
    .frame(minWidth: 560, minHeight: 380)
    .onAppear {
      guard let playback else { return }
      if let token = playback.bearerToken {
        let asset = AVURLAsset(
          url: playback.url,
          options: ["AVURLAssetHTTPHeaderFieldsKey": ["Authorization": "Bearer \(token)"]]
        )
        player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
      } else {
        player = AVPlayer(url: playback.url)
      }
      player?.play()
    }
    .onDisappear {
      player?.pause()
      player = nil
    }
  }
}

/// Full-resolution zoomable Lightbox sheet for Mac inline visuals.
private struct InlineVisualLightboxSheet: View {
  let item: InlineVisualItem
  @Environment(\.dismiss) private var dismiss
  @Environment(\.hubMediaAuth) private var hubMediaAuth
  @State private var zoomScale: CGFloat = 1.0

  var body: some View {
    VStack(spacing: 12) {
      HStack(spacing: 10) {
        Text(item.badgeText)
          .font(.system(size: 10, weight: .bold))
          .foregroundStyle(item.normalizedKind == "after" ? WorkspaceTheme.accentForeground : .white)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(
            item.normalizedKind == "after" ? WorkspaceTheme.live : Color.black.opacity(0.75),
            in: Capsule()
          )
        Text(item.label ?? item.url)
          .font(.headline)
          .foregroundStyle(WorkspaceTheme.ink)
          .lineLimit(1)
        Spacer()
        HStack(spacing: 6) {
          Button {
            zoomScale = max(0.5, zoomScale - 0.25)
          } label: {
            Image(systemName: "minus.magnifyingglass")
          }
          .buttonStyle(.bordered)
          .controlSize(.small)

          Button("\(Int((zoomScale * 100).rounded()))%") {
            zoomScale = 1.0
          }
          .buttonStyle(.bordered)
          .controlSize(.small)

          Button {
            zoomScale = min(3.0, zoomScale + 0.25)
          } label: {
            Image(systemName: "plus.magnifyingglass")
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
        }
        if let externalURL = item.resolvedPreviewURL(auth: hubMediaAuth) {
          Link("Open in Browser", destination: externalURL)
            .font(.caption)
        }
        Button("Close") { dismiss() }
          .keyboardShortcut(.cancelAction)
      }

      Divider()

      ScrollView([.horizontal, .vertical]) {
        AuthenticatedHubImage(
          rawURL: item.url,
          contentMode: .fit,
          showExternalFallbackLink: true,
          placeholderMinHeight: 320
        )
        .frame(
          maxWidth: 880 * zoomScale,
          maxHeight: 620 * zoomScale
        )
        .frame(minWidth: 520, minHeight: 340)
        .padding(8)
      }
      .background(WorkspaceTheme.surfaceFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
    .padding(16)
    .frame(minWidth: 640, minHeight: 460)
  }
}

/// Interactive Before/After comparison view supporting both side-by-side and draggable wipe slider modes.
struct BeforeAfterComparisonView: View {
  let before: InlineVisualItem
  let after: InlineVisualItem
  var maxHeight: CGFloat = 260
  let onTapItem: (InlineVisualItem) -> Void

  enum DisplayMode: String, CaseIterable, Identifiable {
    case slider = "Slider"
    case sideBySide = "Side-by-Side"
    var id: String { rawValue }
  }

  @State private var mode: DisplayMode = .slider
  @State private var splitFraction: CGFloat = 0.5

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Text("Before → After")
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(WorkspaceTheme.inkSecondary)
        Spacer(minLength: 0)
        Picker("Comparison mode", selection: $mode) {
          ForEach(DisplayMode.allCases) { item in
            Text(item.rawValue).tag(item)
          }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .controlSize(.small)
        .frame(width: 170)
      }

      if mode == .sideBySide {
        HStack(alignment: .top, spacing: 8) {
          pairTile(before, label: before.label ?? "Before", isAfter: false)
          pairTile(after, label: after.label ?? "After", isAfter: true)
        }
      } else {
        GeometryReader { geo in
          let w = max(1, geo.size.width)
          let h = maxHeight
          let splitX = w * min(0.95, max(0.05, splitFraction))

          ZStack(alignment: .leading) {
            // After image (full width behind)
            AuthenticatedHubImage(
              rawURL: after.url,
              contentMode: .fit,
              showExternalFallbackLink: false,
              placeholderMinHeight: h
            )
            .frame(width: w, height: h)
            .background(WorkspaceTheme.surfaceFill)

            // Before image (clipped left side)
            AuthenticatedHubImage(
              rawURL: before.url,
              contentMode: .fit,
              showExternalFallbackLink: false,
              placeholderMinHeight: h
            )
            .frame(width: w, height: h)
            .background(WorkspaceTheme.surfaceFill)
            .mask(
              HStack(spacing: 0) {
                Rectangle().frame(width: splitX)
                Spacer(minLength: 0)
              }
            )

            // Vertical divider & drag handle
            Rectangle()
              .fill(Color.white.opacity(0.95))
              .frame(width: 2, height: h)
              .shadow(color: .black.opacity(0.45), radius: 2)
              .offset(x: splitX - 1)

            ZStack {
              Circle()
                .fill(Color.black.opacity(0.75))
                .frame(width: 28, height: 28)
                .overlay(Circle().stroke(Color.white.opacity(0.9), lineWidth: 1.5))
              Image(systemName: "chevron.left.chevron.right")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(.white)
            }
            .offset(x: splitX - 14)

            // Corner badges
            VStack {
              HStack {
                Text("BEFORE")
                  .font(.system(size: 9.5, weight: .bold))
                  .foregroundStyle(.white)
                  .padding(.horizontal, 7)
                  .padding(.vertical, 3)
                  .background(Color.black.opacity(0.72), in: Capsule())
                  .onTapGesture { onTapItem(before) }
                Spacer()
                Text("AFTER")
                  .font(.system(size: 9.5, weight: .bold))
                  .foregroundStyle(WorkspaceTheme.accentForeground)
                  .padding(.horizontal, 7)
                  .padding(.vertical, 3)
                  .background(WorkspaceTheme.live, in: Capsule())
                  .onTapGesture { onTapItem(after) }
              }
              .padding(8)
              Spacer()
            }
          }
          .frame(width: w, height: h)
          .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
              .strokeBorder(WorkspaceTheme.edgeStrong, lineWidth: 0.75)
          )
          .contentShape(Rectangle())
          .gesture(
            DragGesture(minimumDistance: 0)
              .onChanged { value in
                splitFraction = min(0.95, max(0.05, value.location.x / w))
              }
          )
        }
        .frame(height: maxHeight)
      }
    }
  }

  private func pairTile(_ item: InlineVisualItem, label: String, isAfter: Bool) -> some View {
    Button { onTapItem(item) } label: {
      VStack(alignment: .leading, spacing: 0) {
        ZStack(alignment: .topLeading) {
          AuthenticatedHubImage(
            rawURL: item.url,
            contentMode: .fit,
            showExternalFallbackLink: false,
            placeholderMinHeight: min(140, maxHeight)
          )
          .frame(maxWidth: .infinity, maxHeight: maxHeight)
          .background(WorkspaceTheme.surfaceFill)
          .clipped()

          Text(isAfter ? "AFTER" : "BEFORE")
            .font(.system(size: 9.5, weight: .bold))
            .foregroundStyle(isAfter ? WorkspaceTheme.accentForeground : .white)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(isAfter ? WorkspaceTheme.live : Color.black.opacity(0.72), in: Capsule())
            .padding(8)
        }
        Text(label)
          .font(WorkspaceTheme.Typography.caption)
          .foregroundStyle(WorkspaceTheme.inkSecondary)
          .lineLimit(1)
          .padding(.horizontal, 8)
          .padding(.vertical, 5)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(WorkspaceTheme.surface)
      }
      .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(WorkspaceTheme.edgeStrong, lineWidth: 0.5))
    }
    .buttonStyle(.plain)
  }
}
