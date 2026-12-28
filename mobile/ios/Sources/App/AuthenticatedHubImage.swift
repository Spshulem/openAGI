import ImageIO
import SwiftUI
import UIKit

/// Active Hub base URL + bearer token injected via SwiftUI `@Environment(\.hubMediaAuth)`.
/// Only attaches `Authorization: Bearer <token>` when the resolved URL targets
/// the active Hub host so tokens are never leaked to external URLs.
public struct HubMediaAuthContext: Equatable, Sendable {
    public let baseURL: URL?
    public let bearerToken: String?

    public static let empty = HubMediaAuthContext(baseURL: nil, bearerToken: nil)

    public init(baseURL: URL?, bearerToken: String?) {
        self.baseURL = baseURL
        let trimmed = bearerToken?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.bearerToken = (trimmed?.isEmpty == false) ? trimmed : nil
    }

    /// Resolves relative Hub paths (e.g. `/api/media/med_...`) against `baseURL`,
    /// or parses absolute `http://` / `https://` URLs directly.
    public func resolveURL(_ raw: String) -> URL? {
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
    public func shouldAttachAuth(to url: URL) -> Bool {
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

    public func isExternalURL(_ raw: String) -> Bool {
        guard let resolved = resolveURL(raw) else { return false }
        guard let baseURL,
              let resolvedHost = resolved.host?.lowercased(),
              let baseHost = baseURL.host?.lowercased() else {
            return !raw.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
        }
        if resolvedHost != baseHost { return true }
        return Self.effectivePort(for: resolved) != Self.effectivePort(for: baseURL)
    }

    public func authorizedRequest(for raw: String) -> URLRequest? {
        guard let url = resolveURL(raw) else { return nil }
        var req = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 25)
        req.httpMethod = "GET"
        if shouldAttachAuth(to: url), let token = bearerToken {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            req.setValue("openagi-ios", forHTTPHeaderField: "X-OpenAGI-Client")
        }
        return req
    }

    private static func effectivePort(for url: URL) -> Int {
        if let port = url.port { return port }
        return url.scheme?.lowercased() == "https" ? 443 : 80
    }
}

private struct HubMediaAuthContextKey: EnvironmentKey {
    nonisolated static let defaultValue: HubMediaAuthContext = .empty
}

extension EnvironmentValues {
    var hubMediaAuth: HubMediaAuthContext {
        get { self[HubMediaAuthContextKey.self] }
        set { self[HubMediaAuthContextKey.self] = newValue }
    }
}

/// Shared `NSCache`-backed loader for Hub-authenticated and external images on iOS.
@MainActor
final class HubImageLoader {
    static let shared = HubImageLoader()

    private let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 100
        c.totalCostLimit = 64 * 1024 * 1024
        return c
    }()

    private var inFlight: [String: Task<UIImage?, Never>] = [:]
    private let session: URLSession

    init(session: URLSession = .shared) {
        self.session = session
    }

    func cacheKey(for rawURL: String, auth: HubMediaAuthContext) -> String? {
        guard let url = auth.resolveURL(rawURL) else { return nil }
        let suffix = auth.shouldAttachAuth(to: url) ? "|auth" : "|pub"
        return url.absoluteString + suffix
    }

    func cachedImage(for rawURL: String, auth: HubMediaAuthContext) -> UIImage? {
        guard let key = cacheKey(for: rawURL, auth: auth) else { return nil }
        return cache.object(forKey: key as NSString)
    }

    func load(rawURL: String, auth: HubMediaAuthContext) async -> UIImage? {
        guard let request = auth.authorizedRequest(for: rawURL),
              let key = cacheKey(for: rawURL, auth: auth) else {
            return nil
        }
        if let cached = cache.object(forKey: key as NSString) {
            return cached
        }
        if let existing = inFlight[key] {
            return await existing.value
        }

        let urlSession = self.session
        let task = Task<UIImage?, Never> {
            do {
                let (data, response) = try await urlSession.data(for: request)
                guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode),
                      !data.isEmpty else {
                    return nil
                }
                return await Task.detached(priority: .userInitiated) {
                    Self.decodeDownsampledImage(data: data, maxPixelSize: 1200)
                }.value
            } catch {
                return nil
            }
        }
        inFlight[key] = task
        let result = await task.value
        inFlight.removeValue(forKey: key)
        if let result {
            let cost = Int(max(1, result.size.width * result.size.height * result.scale * result.scale * 4))
            cache.setObject(result, forKey: key as NSString, cost: cost)
        }
        return result
    }

    nonisolated private static func decodeDownsampledImage(data: Data, maxPixelSize: Int) -> UIImage? {
        let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
        if let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) {
            let thumbOptions: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maxPixelSize
            ]
            if let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary) {
                let image = UIImage(cgImage: cgImage)
                return image.preparingForDisplay() ?? image
            }
        }
        guard let image = UIImage(data: data) else { return nil }
        return image.preparingForDisplay() ?? image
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
    @State private var image: UIImage? = nil
    @State private var didFail: Bool = false

    private var taskKey: String {
        "\(rawURL)|\(hubMediaAuth.baseURL?.absoluteString ?? "")|\(hubMediaAuth.bearerToken != nil)"
    }

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: contentMode)
                    .transition(.opacity.animation(.easeOut(duration: 0.18)))
            } else if didFail {
                VStack(spacing: 6) {
                    Image(systemName: "photo")
                        .font(.title3)
                        .foregroundStyle(Theme.muted)
                    Text("Unable to load visual")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                    if showExternalFallbackLink,
                       hubMediaAuth.isExternalURL(rawURL),
                       let externalURL = hubMediaAuth.resolveURL(rawURL) {
                        Link("Open link", destination: externalURL)
                            .font(.caption.weight(.medium))
                    }
                }
                .frame(maxWidth: .infinity, minHeight: placeholderMinHeight)
                .background(Theme.surfaceFill)
            } else {
                ZStack {
                    Theme.surfaceFill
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
                return
            }
            self.didFail = false
            let loaded = await HubImageLoader.shared.load(rawURL: rawURL, auth: hubMediaAuth)
            guard !Task.isCancelled else { return }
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
/// and horizontal multi-image strips with a tap-to-zoom full-screen Lightbox.
struct InlineVisualGalleryView: View {
    let items: [InlineVisualItem]
    var compact: Bool = false

    @Environment(\.hubMediaAuth) private var hubMediaAuth
    @State private var lightboxItem: InlineVisualItem? = nil

    private enum DisplayChunk: Identifiable {
        case pair(id: String, before: InlineVisualItem, after: InlineVisualItem)
        case single(InlineVisualItem)
        case strip(id: String, items: [InlineVisualItem])

        var id: String {
            switch self {
            case let .pair(id, _, _): return "pair:\(id)"
            case let .single(item): return "single:\(item.id)"
            case let .strip(id, _): return "strip:\(id)"
            }
        }
    }

    private var imageItems: [InlineVisualItem] {
        items.filter { $0.resolvedMediaType == "image" }
    }

    private var richMediaItems: [SupervisorDecisionView.Media] {
        items.filter { $0.resolvedMediaType != "image" }.map { $0.asDecisionMedia() }
    }

    private var displayChunks: [DisplayChunk] {
        let normalized = InlineVisualItem.pairConsecutive(imageItems)
        var consumedIDs: Set<String> = []
        var chunks: [DisplayChunk] = []
        var pendingUnpaired: [InlineVisualItem] = []

        func flushUnpaired() {
            guard !pendingUnpaired.isEmpty else { return }
            if pendingUnpaired.count == 1 {
                chunks.append(.single(pendingUnpaired[0]))
            } else {
                let key = pendingUnpaired.map(\.id).joined(separator: "|")
                chunks.append(.strip(id: key, items: pendingUnpaired))
            }
            pendingUnpaired.removeAll()
        }

        for item in normalized {
            if consumedIDs.contains(item.id) { continue }
            if let groupId = item.pairGroupId {
                let siblings = normalized.filter { $0.pairGroupId == groupId && !consumedIDs.contains($0.id) }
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
            if !imageItems.isEmpty {
                if compact {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(InlineVisualItem.pairConsecutive(imageItems)) { item in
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
                                maxHeight: 220,
                                onTapItem: { lightboxItem = $0 }
                            )
                        case let .single(item):
                            visualCard(item, maxImageHeight: 280, showKindBadge: item.normalizedKind != "screenshot")
                        case let .strip(_, stripItems):
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 10) {
                                    ForEach(stripItems) { item in
                                        visualCard(item, maxImageHeight: 180, showKindBadge: item.normalizedKind != "screenshot")
                                            .frame(width: 230)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if !richMediaItems.isEmpty {
                DecisionMediaGallery(media: richMediaItems, compact: compact)
            }
        }
        .accessibilityIdentifier("inline-visual-gallery")
        .fullScreenCover(item: $lightboxItem) { item in
            InlineVisualLightboxView(item: item)
                .environment(\.hubMediaAuth, hubMediaAuth)
        }
    }

    private func badgeBackground(for item: InlineVisualItem) -> Color {
        switch item.normalizedKind {
        case "after":
            return Theme.live
        case "diff":
            return Theme.caution
        default:
            return Color.black.opacity(0.72)
        }
    }

    private func visualCard(_ item: InlineVisualItem, maxImageHeight: CGFloat, showKindBadge: Bool) -> some View {
        Button {
            lightboxItem = item
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                ZStack(alignment: .topLeading) {
                    AuthenticatedHubImage(
                        rawURL: item.url,
                        contentMode: .fit,
                        showExternalFallbackLink: false,
                        placeholderMinHeight: min(130, maxImageHeight)
                    )
                    .frame(maxWidth: .infinity, maxHeight: maxImageHeight)
                    .background(Theme.surfaceFill)
                    .clipped()

                    if showKindBadge {
                        Text(item.badgeText)
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(badgeBackground(for: item), in: Capsule())
                            .padding(7)
                    }
                }

                if let caption = item.label, !caption.isEmpty {
                    Text(caption)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Theme.surface)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(Theme.edge, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(item.label ?? item.badgeText)
    }

    private func compactTile(_ item: InlineVisualItem) -> some View {
        Button {
            lightboxItem = item
        } label: {
            ZStack(alignment: .topLeading) {
                AuthenticatedHubImage(
                    rawURL: item.url,
                    contentMode: .fill,
                    showExternalFallbackLink: false,
                    placeholderMinHeight: 74
                )
                .frame(width: 112, height: 74)
                .clipped()

                Text(item.badgeText)
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(badgeBackground(for: item), in: Capsule())
                    .padding(5)
            }
            .frame(width: 112, height: 74)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(Theme.edge, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(item.label ?? item.badgeText)
    }
}

/// Interactive Before/After comparison view supporting both draggable wipe slider
/// and side-by-side modes on iOS.
struct BeforeAfterComparisonView: View {
    let before: InlineVisualItem
    let after: InlineVisualItem
    var maxHeight: CGFloat = 220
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
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                Spacer(minLength: 0)
                Picker("Comparison mode", selection: $mode) {
                    ForEach(DisplayMode.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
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
                        AuthenticatedHubImage(
                            rawURL: after.url,
                            contentMode: .fit,
                            showExternalFallbackLink: false,
                            placeholderMinHeight: h
                        )
                        .frame(width: w, height: h)
                        .background(Theme.surfaceFill)

                        AuthenticatedHubImage(
                            rawURL: before.url,
                            contentMode: .fit,
                            showExternalFallbackLink: false,
                            placeholderMinHeight: h
                        )
                        .frame(width: w, height: h)
                        .background(Theme.surfaceFill)
                        .mask(
                            HStack(spacing: 0) {
                                Rectangle().frame(width: splitX)
                                Spacer(minLength: 0)
                            }
                        )

                        Rectangle()
                            .fill(Color.white.opacity(0.95))
                            .frame(width: 2, height: h)
                            .shadow(color: .black.opacity(0.45), radius: 2)
                            .offset(x: splitX - 1)

                        ZStack {
                            Circle()
                                .fill(Color.black.opacity(0.75))
                                .frame(width: 30, height: 30)
                                .overlay(Circle().stroke(Color.white.opacity(0.9), lineWidth: 1.5))
                            Image(systemName: "chevron.left.chevron.right")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(.white)
                        }
                        .offset(x: splitX - 15)

                        VStack {
                            HStack {
                                Text("BEFORE")
                                    .font(.caption2.weight(.bold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 3)
                                    .background(Color.black.opacity(0.72), in: Capsule())
                                    .onTapGesture { onTapItem(before) }
                                Spacer()
                                Text("AFTER")
                                    .font(.caption2.weight(.bold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 3)
                                    .background(Theme.live, in: Capsule())
                                    .onTapGesture { onTapItem(after) }
                            }
                            .padding(8)
                            Spacer()
                        }
                    }
                    .frame(width: w, height: h)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(Theme.edge, lineWidth: 1)
                    )
                    .contentShape(Rectangle())
                    .gesture(
                        DragGesture(minimumDistance: 6)
                            .onChanged { value in
                                splitFraction = min(0.95, max(0.05, value.location.x / w))
                            }
                    )
                }
                .frame(height: maxHeight)
                .accessibilityIdentifier("before-after-slider")
            }
        }
    }

    private func pairTile(_ item: InlineVisualItem, label: String, isAfter: Bool) -> some View {
        Button {
            onTapItem(item)
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                ZStack(alignment: .topLeading) {
                    AuthenticatedHubImage(
                        rawURL: item.url,
                        contentMode: .fit,
                        showExternalFallbackLink: false,
                        placeholderMinHeight: min(130, maxHeight)
                    )
                    .frame(maxWidth: .infinity, maxHeight: min(190, maxHeight))
                    .background(Theme.surfaceFill)
                    .clipped()

                    Text(isAfter ? "AFTER" : "BEFORE")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(isAfter ? Theme.live : Color.black.opacity(0.72), in: Capsule())
                        .padding(7)
                }

                Text(label)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Theme.surface)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(Theme.edge, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// Tap-to-zoom full-screen Lightbox for iOS inline visuals.
private struct InlineVisualLightboxView: View {
    let item: InlineVisualItem
    @Environment(\.dismiss) private var dismiss
    @Environment(\.hubMediaAuth) private var hubMediaAuth

    @State private var scale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0

    var body: some View {
        NavigationStack {
            ScrollView([.horizontal, .vertical]) {
                VStack(spacing: 12) {
                    AuthenticatedHubImage(
                        rawURL: item.url,
                        contentMode: .fit,
                        showExternalFallbackLink: true,
                        placeholderMinHeight: 280
                    )
                    .scaleEffect(scale)
                    .gesture(
                        MagnifyGesture()
                            .onChanged { value in
                                scale = min(4.0, max(1.0, lastScale * value.magnification))
                            }
                            .onEnded { _ in
                                lastScale = scale
                            }
                    )
                    .onTapGesture(count: 2) {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            if scale > 1.05 {
                                scale = 1.0
                                lastScale = 1.0
                            } else {
                                scale = 2.2
                                lastScale = 2.2
                            }
                        }
                    }

                    if let caption = item.label, !caption.isEmpty {
                        Text(caption)
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal)
                    }
                }
                .frame(maxWidth: .infinity)
                .padding()
            }
            .background(Color(.systemBackground))
            .navigationTitle(item.badgeText.capitalized)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if hubMediaAuth.isExternalURL(item.url),
                   let externalURL = hubMediaAuth.resolveURL(item.url) {
                    ToolbarItem(placement: .topBarLeading) {
                        Link("Open", destination: externalURL)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}
