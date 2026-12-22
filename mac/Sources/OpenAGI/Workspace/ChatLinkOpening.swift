import AppKit
import CryptoKit
import SwiftUI
import WebKit

// Links inside chat messages.
//
// Agents link reports as bare paths: `[Open the teardown](/home/dev/.../index.html)`.
// SwiftUI's Markdown turns that into a URL with no scheme, and handing it to
// macOS fails with "The application can't be opened. -50". Every chat link is
// routed here instead: web links go to the default browser (or the in-app
// browser), files on this Mac open in their app (HTML in the browser), and
// files that live on the computer running the chat are fetched through the hub
// first. Anything that can't be opened says why in a notice, never a Finder alert.

enum ChatLinkOpenMode: String, CaseIterable, Identifiable, Sendable {
  case defaultBrowser
  case inApp

  static let storageKey = "workspace.chatLinkOpenMode"

  var id: String { rawValue }

  var title: String {
    switch self {
    case .defaultBrowser: return "Default browser"
    case .inApp: return "OpenAGI browser"
    }
  }

  static func stored(_ defaults: UserDefaults = .standard) -> ChatLinkOpenMode {
    ChatLinkOpenMode(rawValue: defaults.string(forKey: storageKey) ?? "") ?? .defaultBrowser
  }
}

/// The chat a link was clicked in: which thread can serve its files, the
/// folder relative paths are written against, and the computer's name.
struct ChatLinkContext: Equatable, Sendable {
  var threadKey: String?
  var cwd: String?
  var hostLabel: String?

  static let none = ChatLinkContext()
}

private struct ChatLinkContextKey: EnvironmentKey {
  static let defaultValue = ChatLinkContext.none
}

extension EnvironmentValues {
  var chatLinkContext: ChatLinkContext {
    get { self[ChatLinkContextKey.self] }
    set { self[ChatLinkContextKey.self] = newValue }
  }
}

enum ChatLinkTarget: Equatable, Sendable {
  /// http(s): a browser opens it.
  case web(URL)
  /// mailto:, slack:, vscode:, openagi: … the app registered for it.
  case otherScheme(URL)
  /// A file that exists on this Mac.
  case localFile(URL)
  /// A full path that isn't on this Mac; the chat's computer may have it.
  case remoteFile(path: String)
  /// A relative path with no folder to resolve it against, or a bare anchor.
  case unresolved(String)
}

enum ChatLinkResolver {
  static func resolve(
    _ url: URL,
    cwd: String?,
    home: String = NSHomeDirectory(),
    fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
  ) -> ChatLinkTarget {
    let scheme = url.scheme?.lowercased() ?? ""
    switch scheme {
    case "http", "https":
      return .web(url)
    case "file":
      return resolvePath(url.path, cwd: cwd, home: home, fileExists: fileExists)
    case "":
      break
    default:
      // "C:" is a Windows drive letter, not a URL scheme.
      if scheme.count == 1 { return .unresolved(url.absoluteString.removingPercentEncoding ?? url.absoluteString) }
      return .otherScheme(url)
    }
    let raw = url.path.isEmpty ? (url.absoluteString.removingPercentEncoding ?? url.absoluteString) : url.path
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.lowercased().hasPrefix("www."), let web = URL(string: "https://" + trimmed) {
      return .web(web)
    }
    return resolvePath(trimmed, cwd: cwd, home: home, fileExists: fileExists)
  }

  static func resolvePath(
    _ raw: String,
    cwd: String?,
    home: String,
    fileExists: (String) -> Bool
  ) -> ChatLinkTarget {
    var path = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if path.hasPrefix("<"), path.hasSuffix(">"), path.count >= 2 {
      path = String(path.dropFirst().dropLast())
    }
    guard !path.isEmpty, !path.hasPrefix("#") else { return .unresolved(raw) }
    if path == "~" || path.hasPrefix("~/") {
      path = home + path.dropFirst()
    }
    if !path.hasPrefix("/") {
      let base = cwd?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      guard base.hasPrefix("/") else { return .unresolved(path) }
      path = (base as NSString).appendingPathComponent(path)
    }
    path = (path as NSString).standardizingPath
    let candidates = pathCandidates(path)
    if let found = candidates.first(where: fileExists) {
      return .localFile(URL(fileURLWithPath: found))
    }
    return .remoteFile(path: candidates.last ?? path)
  }

  /// `src/app.swift:42` and `report.md:10:3` name a file at a line; the file is
  /// the path without that suffix.
  static func pathCandidates(_ path: String) -> [String] {
    guard let range = path.range(of: #":\d+(?::\d+)?$"#, options: .regularExpression) else { return [path] }
    let stripped = String(path[..<range.lowerBound])
    return stripped.isEmpty ? [path] : [path, stripped]
  }

  static func isHTML(_ url: URL) -> Bool {
    ["html", "htm", "xhtml"].contains(url.pathExtension.lowercased())
  }
}

/// Files an HTML report loads from beside itself (`<img src="01.jpg">`), so a
/// report fetched from another computer opens with its images.
enum ChatHTMLAssets {
  static let maxReferences = 300

  private static let referencePattern = try? NSRegularExpression(
    pattern: #"(?i)\b(?:src|href|poster|data-src)\s*=\s*["']([^"'<>]+)["']"#
  )

  static func relativeReferences(in html: String) -> [String] {
    guard let regex = referencePattern else { return [] }
    let range = NSRange(html.startIndex..., in: html)
    var seen = Set<String>()
    var out: [String] = []
    for match in regex.matches(in: html, range: range) {
      guard let r = Range(match.range(at: 1), in: html) else { continue }
      guard let clean = normalizedRelative(String(html[r])), seen.insert(clean).inserted else { continue }
      out.append(clean)
      if out.count >= maxReferences { break }
    }
    return out
  }

  /// A path inside the report's folder, or nil for anything else: absolute
  /// paths, other hosts, schemes, anchors, and `..` that climbs out.
  static func normalizedRelative(_ raw: String) -> String? {
    var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if let cut = value.firstIndex(where: { $0 == "?" || $0 == "#" }) { value = String(value[..<cut]) }
    value = value.removingPercentEncoding ?? value
    guard !value.isEmpty, !value.hasPrefix("/"), !value.hasPrefix("\\") else { return nil }
    if let colon = value.firstIndex(of: ":"), !value[..<colon].contains("/") { return nil }
    var parts: [Substring] = []
    for part in value.split(separator: "/", omittingEmptySubsequences: true) {
      if part == "." { continue }
      if part == ".." {
        guard !parts.isEmpty else { return nil }
        parts.removeLast()
        continue
      }
      parts.append(part)
    }
    guard !parts.isEmpty, !value.hasSuffix("/") else { return nil }
    return parts.joined(separator: "/")
  }
}

enum ChatRemoteFileCache {
  static var baseDirectory: URL {
    let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
      ?? URL(fileURLWithPath: NSTemporaryDirectory())
    return caches.appendingPathComponent("OpenAGI/ChatFiles", isDirectory: true)
  }

  /// One folder per remote folder per chat, so a report and its images keep
  /// their relative layout and two chats never share a copy.
  static func directory(threadKey: String, remotePath: String, base: URL = baseDirectory) -> URL {
    let folder = (remotePath as NSString).deletingLastPathComponent
    let digest = SHA256.hash(data: Data("\(threadKey)\n\(folder)".utf8))
    let name = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    return base.appendingPathComponent(name, isDirectory: true)
  }

  static func safeFileName(_ raw: String) -> String {
    let base = (raw as NSString).lastPathComponent
    let cleaned = base.replacingOccurrences(of: ":", with: "_").trimmingCharacters(in: .whitespacesAndNewlines)
    return cleaned.isEmpty || cleaned == "." || cleaned == ".." ? "file" : cleaned
  }
}

/// GET /fleet/api/threads/:key/file — one file the chat linked, from its computer.
struct FleetThreadFileResult: Equatable, Sendable {
  var name: String?
  var mimeType: String?
  var data: Data?
  var status: String
  var detail: String?
  var size: Int?

  var ok: Bool { data != nil }

  static func failure(_ status: String, _ detail: String) -> FleetThreadFileResult {
    FleetThreadFileResult(name: nil, mimeType: nil, data: nil, status: status, detail: detail, size: nil)
  }

  static func decode(_ body: Data, statusCode: Int) -> FleetThreadFileResult {
    let object = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
    if (200..<300).contains(statusCode),
       let encoded = object["contentBase64"] as? String,
       let data = Data(base64Encoded: encoded) {
      return FleetThreadFileResult(
        name: object["name"] as? String,
        mimeType: object["mimeType"] as? String,
        data: data,
        status: "ok",
        detail: nil,
        size: data.count
      )
    }
    let fallbackStatus: String = {
      switch statusCode {
      case 400: return "invalid"
      case 403: return "forbidden"
      case 404: return "not-found"
      case 413: return "too-large"
      default: return "unavailable"
      }
    }()
    let detail = (object["error"] as? String) ?? (object["detail"] as? String)
      ?? (statusCode == 0 ? "Couldn't reach the hub." : "The file couldn't be fetched (HTTP \(statusCode)).")
    return FleetThreadFileResult(
      name: nil,
      mimeType: nil,
      data: nil,
      status: (object["code"] as? String) ?? fallbackStatus,
      detail: detail,
      size: object["size"] as? Int
    )
  }
}

struct ChatLinkNotice: Equatable, Identifiable {
  let id = UUID()
  var text: String
  var isError: Bool
  var isWorking: Bool = false
  /// Offered as "Copy path" so the owner can find the file themselves.
  var copyText: String? = nil
  var revealURL: URL? = nil
}

@MainActor
final class ChatLinkOpener: ObservableObject {
  static let shared = ChatLinkOpener()

  @Published private(set) var notice: ChatLinkNotice?

  /// Replaced in tests. Fetches one file a chat linked from that chat's computer.
  var fetchRemoteFile: @MainActor (_ threadKey: String, _ path: String) async -> FleetThreadFileResult = { key, path in
    await FleetConsumer.shared.fetchThreadFile(key, path: path)
  }
  var mode: () -> ChatLinkOpenMode = { ChatLinkOpenMode.stored() }
  var fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
  var cacheBase: URL = ChatRemoteFileCache.baseDirectory
  /// Opens a URL with the default app (or `app`); returns an error message.
  var openWithSystem: @MainActor (_ url: URL, _ app: URL?) async -> String? = { await ChatLinkOpener.systemOpen($0, $1) }
  var showInApp: (URL) -> Void = { ChatInAppBrowser.shared.show($0) }

  private var noticeGeneration = 0
  private static let assetConcurrency = 6
  private static let assetByteBudget = 120 * 1024 * 1024

  func handle(_ url: URL, context: ChatLinkContext) -> OpenURLAction.Result {
    let target = ChatLinkResolver.resolve(url, cwd: context.cwd, fileExists: fileExists)
    Task { await open(target, context: context) }
    return .handled
  }

  func dismissNotice() {
    noticeGeneration += 1
    notice = nil
  }

  func open(_ target: ChatLinkTarget, context: ChatLinkContext) async {
    switch target {
    case let .web(url):
      if mode() == .inApp {
        showInApp(url)
      } else if let error = await openWithSystem(url, nil) {
        show(ChatLinkNotice(text: "Couldn't open \(url.host ?? "that link"): \(error)", isError: true, copyText: url.absoluteString))
      }
    case let .otherScheme(url):
      if await openWithSystem(url, nil) != nil {
        let scheme = url.scheme ?? "this"
        show(ChatLinkNotice(text: "No app on this Mac opens \(scheme): links.", isError: true, copyText: url.absoluteString))
      }
    case let .localFile(url):
      await openLocal(url)
    case let .remoteFile(path):
      await openRemote(path, context: context)
    case let .unresolved(raw):
      show(ChatLinkNotice(
        text: "“\(raw)” isn't a full path, so OpenAGI can't tell which file it means.",
        isError: true,
        copyText: raw
      ))
    }
  }

  private func openLocal(_ url: URL) async {
    let name = url.lastPathComponent
    if ChatLinkResolver.isHTML(url) {
      if mode() == .inApp {
        showInApp(url)
        return
      }
      let browser = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://openagi.app")!)
      if let error = await openWithSystem(url, browser) {
        show(ChatLinkNotice(text: "Couldn't open \(name): \(error)", isError: true, copyText: url.path, revealURL: url))
      }
      return
    }
    if let error = await openWithSystem(url, nil) {
      show(ChatLinkNotice(text: "No app on this Mac opened \(name): \(error)", isError: true, copyText: url.path, revealURL: url))
    }
  }

  private func openRemote(_ path: String, context: ChatLinkContext) async {
    let name = (path as NSString).lastPathComponent
    let host = context.hostLabel?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? "the computer running this chat"
    guard let threadKey = context.threadKey?.trimmingCharacters(in: .whitespacesAndNewlines), !threadKey.isEmpty else {
      show(ChatLinkNotice(text: "\(name) isn't on this Mac. It is on another computer, so copy the path to open it there.", isError: true, copyText: path))
      return
    }
    let generation = show(ChatLinkNotice(text: "Getting \(name) from \(host)…", isError: false, isWorking: true), autoHide: nil)
    let result = await fetchRemoteFile(threadKey, path)
    guard let data = result.data else {
      show(ChatLinkNotice(text: result.detail ?? "Couldn't get \(name) from \(host).", isError: true, copyText: path))
      return
    }
    let folder = ChatRemoteFileCache.directory(threadKey: threadKey, remotePath: path, base: cacheBase)
    let local = folder.appendingPathComponent(ChatRemoteFileCache.safeFileName(result.name ?? name))
    do {
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      try data.write(to: local, options: .atomic)
    } catch {
      show(ChatLinkNotice(text: "Couldn't save \(name) on this Mac: \(error.localizedDescription)", isError: true, copyText: path))
      return
    }
    if ChatLinkResolver.isHTML(local), let html = String(data: data, encoding: .utf8) {
      let missing = await fetchAssets(of: html, remotePath: path, threadKey: threadKey, into: folder, host: host, name: name)
      if missing > 0 {
        show(ChatLinkNotice(text: "Opened \(name) from \(host); \(missing) of its files couldn't be copied, so some images may be missing.", isError: false, copyText: path))
      } else if noticeGeneration == generation {
        dismissNotice()
      }
    } else if noticeGeneration == generation {
      dismissNotice()
    }
    await openLocal(local)
  }

  /// Copies what the report loads from beside itself. Returns how many failed.
  private func fetchAssets(of html: String, remotePath: String, threadKey: String, into folder: URL, host: String, name: String) async -> Int {
    let refs = ChatHTMLAssets.relativeReferences(in: html)
    guard !refs.isEmpty else { return 0 }
    let remoteFolder = (remotePath as NSString).deletingLastPathComponent
    var done = 0
    var missing = 0
    var bytes = 0
    var index = 0
    while index < refs.count {
      let batch = Array(refs[index..<min(index + Self.assetConcurrency, refs.count)])
      index += batch.count
      show(ChatLinkNotice(text: "Getting \(name) from \(host)… \(done)/\(refs.count) files", isError: false, isWorking: true), autoHide: nil)
      let fetch = fetchRemoteFile
      let results = await withTaskGroup(of: (String, FleetThreadFileResult).self) { group in
        for ref in batch {
          group.addTask { @MainActor in (ref, await fetch(threadKey, remoteFolder + "/" + ref)) }
        }
        var collected: [(String, FleetThreadFileResult)] = []
        for await item in group { collected.append(item) }
        return collected
      }
      for (ref, result) in results {
        done += 1
        guard let data = result.data, bytes + data.count <= Self.assetByteBudget else {
          // Links to other pages that aren't files beside the report are fine to skip.
          if result.status != "invalid" { missing += 1 }
          continue
        }
        bytes += data.count
        let destination = folder.appendingPathComponent(ref)
        guard destination.standardizedFileURL.path.hasPrefix(folder.standardizedFileURL.path + "/") else { continue }
        do {
          try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
          try data.write(to: destination, options: .atomic)
        } catch {
          missing += 1
        }
      }
    }
    return missing
  }

  @discardableResult
  private func show(_ notice: ChatLinkNotice, autoHide: TimeInterval? = 8) -> Int {
    noticeGeneration += 1
    let generation = noticeGeneration
    self.notice = notice
    if let autoHide {
      Task { @MainActor [weak self] in
        try? await Task.sleep(for: .seconds(autoHide))
        guard let self, self.noticeGeneration == generation else { return }
        self.notice = nil
      }
    }
    return generation
  }

  nonisolated static func systemOpen(_ url: URL, _ app: URL?) async -> String? {
    await withCheckedContinuation { continuation in
      let configuration = NSWorkspace.OpenConfiguration()
      configuration.activates = true
      let finish: @Sendable (NSRunningApplication?, Error?) -> Void = { _, error in
        continuation.resume(returning: error?.localizedDescription)
      }
      if let app {
        NSWorkspace.shared.open([url], withApplicationAt: app, configuration: configuration, completionHandler: finish)
      } else {
        NSWorkspace.shared.open(url, configuration: configuration, completionHandler: finish)
      }
    }
  }
}

private extension String {
  var nonEmpty: String? { isEmpty ? nil : self }
}

/// A small notice at the bottom of the window, in place of Finder's alert.
struct ChatLinkNoticeView: View {
  @ObservedObject var opener: ChatLinkOpener = .shared

  var body: some View {
    if let notice = opener.notice {
      HStack(alignment: .center, spacing: 10) {
        if notice.isWorking {
          ProgressView().controlSize(.small)
        } else {
          Image(systemName: notice.isError ? "exclamationmark.triangle.fill" : "checkmark.circle")
            .foregroundStyle(notice.isError ? WorkspaceTheme.caution : WorkspaceTheme.live)
        }
        Text(notice.text)
          .font(.callout)
          .foregroundStyle(WorkspaceTheme.ink)
          .lineLimit(3)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 4)
        if let copy = notice.copyText {
          Button("Copy path") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(copy, forType: .string)
          }
          .controlSize(.small)
        }
        if let reveal = notice.revealURL {
          Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([reveal]) }
            .controlSize(.small)
        }
        Button {
          opener.dismissNotice()
        } label: {
          Image(systemName: "xmark")
        }
        .buttonStyle(.plain)
        .foregroundStyle(WorkspaceTheme.muted)
        .help("Dismiss")
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
      .frame(maxWidth: 560)
      .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(WorkspaceTheme.edge, lineWidth: 0.5))
      .shadow(color: .black.opacity(0.18), radius: 12, y: 4)
      .padding(.bottom, 18)
      .transition(.move(edge: .bottom).combined(with: .opacity))
      .accessibilityElement(children: .contain)
    }
  }
}

extension View {
  /// Routes every link clicked inside this view through `ChatLinkOpener`.
  func chatLinkHandling(_ context: ChatLinkContext) -> some View {
    environment(\.openURL, OpenURLAction { url in
      ChatLinkOpener.shared.handle(url, context: context)
    })
    .environment(\.chatLinkContext, context)
  }
}

// MARK: - In-app browser

@MainActor
final class ChatInAppBrowserModel: NSObject, ObservableObject, WKNavigationDelegate {
  let webView: WKWebView
  @Published var title = ""
  @Published var canGoBack = false
  @Published var canGoForward = false
  @Published var currentURL: URL?

  override init() {
    webView = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
    super.init()
    webView.navigationDelegate = self
    webView.allowsBackForwardNavigationGestures = true
  }

  func load(_ url: URL) {
    currentURL = url
    if url.isFileURL {
      webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
    } else {
      webView.load(URLRequest(url: url))
    }
  }

  func openInDefaultBrowser() {
    guard let url = webView.url ?? currentURL else { return }
    if url.isFileURL, let browser = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://openagi.app")!) {
      NSWorkspace.shared.open([url], withApplicationAt: browser, configuration: NSWorkspace.OpenConfiguration())
    } else {
      NSWorkspace.shared.open(url)
    }
  }

  private func sync() {
    title = webView.title?.isEmpty == false ? webView.title! : (webView.url?.host ?? webView.url?.lastPathComponent ?? "")
    canGoBack = webView.canGoBack
    canGoForward = webView.canGoForward
    if let url = webView.url { currentURL = url }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    sync()
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    sync()
  }

  // Links the page itself can't show (mailto:, other apps) go to the system.
  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
    let url = navigationAction.request.url
    let scheme = url?.scheme?.lowercased() ?? ""
    if ["http", "https", "file", "about", "data", "blob"].contains(scheme) || scheme.isEmpty {
      decisionHandler(.allow)
      return
    }
    if let url { NSWorkspace.shared.open(url) }
    decisionHandler(.cancel)
  }
}

private struct ChatWebViewRepresentable: NSViewRepresentable {
  let webView: WKWebView
  func makeNSView(context: Context) -> WKWebView { webView }
  func updateNSView(_ nsView: WKWebView, context: Context) {}
}

struct ChatInAppBrowserView: View {
  @ObservedObject var model: ChatInAppBrowserModel

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        Button { model.webView.goBack() } label: { Image(systemName: "chevron.left") }
          .disabled(!model.canGoBack)
          .help("Back")
        Button { model.webView.goForward() } label: { Image(systemName: "chevron.right") }
          .disabled(!model.canGoForward)
          .help("Forward")
        Button { model.webView.reload() } label: { Image(systemName: "arrow.clockwise") }
          .help("Reload")
        Text(model.currentURL.map { $0.isFileURL ? $0.lastPathComponent : ($0.host ?? $0.absoluteString) } ?? "")
          .font(.callout)
          .foregroundStyle(.secondary)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer()
        Button("Open in Default Browser") { model.openInDefaultBrowser() }
          .controlSize(.small)
      }
      .buttonStyle(.borderless)
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
      Divider()
      ChatWebViewRepresentable(webView: model.webView)
    }
    .frame(minWidth: 640, minHeight: 480)
  }
}

@MainActor
final class ChatInAppBrowser {
  static let shared = ChatInAppBrowser()

  private var window: NSWindow?
  private let model = ChatInAppBrowserModel()
  private var titleObservation: Any?

  func show(_ url: URL) {
    if window == nil {
      let host = NSHostingController(rootView: ChatInAppBrowserView(model: model))
      let win = NSWindow(contentViewController: host)
      win.setContentSize(NSSize(width: 1100, height: 780))
      win.styleMask.insert([.resizable, .closable, .miniaturizable, .titled])
      win.isReleasedWhenClosed = false
      win.setFrameAutosaveName("OpenAGIChatBrowser")
      titleObservation = model.$title.sink { [weak win] title in win?.title = title.isEmpty ? "OpenAGI Browser" : title }
      window = win
    }
    model.load(url)
    window?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }
}
