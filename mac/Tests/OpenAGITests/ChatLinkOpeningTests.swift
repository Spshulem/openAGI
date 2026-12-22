import SwiftUI
import XCTest
@testable import OpenAGI

final class ChatLinkOpeningTests: XCTestCase {
  private let markdownOptions = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)

  /// The URL SwiftUI hands the openURL action for a Markdown link.
  private func link(_ markdown: String) throws -> URL {
    let parsed = try AttributedString(markdown: markdown, options: markdownOptions)
    return try XCTUnwrap(parsed.runs.compactMap(\.link).first)
  }

  // The reported failure: a bare path parses to a URL with no scheme, which
  // macOS refuses with "The application can't be opened. -50".
  func testBarePathLinksHaveNoSchemeAndResolveToFiles() throws {
    let url = try link("[Open the competitive teardown](/home/dev/paseo/migrated/mac/Users/shooby/porto/research/index.html)")
    XCTAssertNil(url.scheme)
    XCTAssertEqual(
      ChatLinkResolver.resolve(url, cwd: nil, fileExists: { _ in false }),
      .remoteFile(path: "/home/dev/paseo/migrated/mac/Users/shooby/porto/research/index.html")
    )
    XCTAssertEqual(
      ChatLinkResolver.resolve(url, cwd: nil, fileExists: { _ in true }),
      .localFile(URL(fileURLWithPath: "/home/dev/paseo/migrated/mac/Users/shooby/porto/research/index.html"))
    )
  }

  func testWebAndOtherSchemesKeepTheirHandlers() throws {
    XCTAssertEqual(ChatLinkResolver.resolve(try link("[Video](https://www.tiktok.com/@a/video/1)"), cwd: nil),
                   .web(URL(string: "https://www.tiktok.com/@a/video/1")!))
    XCTAssertEqual(ChatLinkResolver.resolve(URL(string: "http://example.com")!, cwd: nil), .web(URL(string: "http://example.com")!))
    XCTAssertEqual(ChatLinkResolver.resolve(URL(string: "mailto:a@b.co")!, cwd: nil), .otherScheme(URL(string: "mailto:a@b.co")!))
    XCTAssertEqual(ChatLinkResolver.resolve(URL(string: "www.example.com/x")!, cwd: nil), .web(URL(string: "https://www.example.com/x")!))
  }

  func testFileURLsAngleBracketsSpacesHomeAndLineSuffixes() throws {
    let angle = try link("[Clay storyboard](</Users/shooby/porto/.context/clay board v1.jpg>)")
    XCTAssertEqual(ChatLinkResolver.resolve(angle, cwd: nil, fileExists: { _ in false }),
                   .remoteFile(path: "/Users/shooby/porto/.context/clay board v1.jpg"))
    XCTAssertEqual(ChatLinkResolver.resolve(URL(string: "file:///tmp/r%20one.md")!, cwd: nil, fileExists: { $0 == "/tmp/r one.md" }),
                   .localFile(URL(fileURLWithPath: "/tmp/r one.md")))
    XCTAssertEqual(ChatLinkResolver.resolve(URL(string: "~/Downloads/a.pdf")!, cwd: nil, home: "/Users/me", fileExists: { _ in true }),
                   .localFile(URL(fileURLWithPath: "/Users/me/Downloads/a.pdf")))
    XCTAssertEqual(ChatLinkResolver.resolve(URL(string: "/repo/src/app.swift:42")!, cwd: nil, fileExists: { $0 == "/repo/src/app.swift" }),
                   .localFile(URL(fileURLWithPath: "/repo/src/app.swift")))
    XCTAssertEqual(ChatLinkResolver.resolve(URL(string: "/repo/src/app.swift:42:7")!, cwd: nil, fileExists: { _ in false }),
                   .remoteFile(path: "/repo/src/app.swift"))
  }

  func testRelativePathsUseTheChatFolderOrSayTheyCannot() throws {
    let relative = try link("[teardown](research/2026-12-21-product-theory/index.html)")
    XCTAssertEqual(ChatLinkResolver.resolve(relative, cwd: "/home/dev/porto", fileExists: { _ in false }),
                   .remoteFile(path: "/home/dev/porto/research/2026-12-21-product-theory/index.html"))
    XCTAssertEqual(ChatLinkResolver.resolve(relative, cwd: nil), .unresolved("research/2026-12-21-product-theory/index.html"))
    XCTAssertEqual(ChatLinkResolver.resolve(URL(string: "../x/../y.md")!, cwd: "/a/b", fileExists: { _ in false }),
                   .remoteFile(path: "/a/y.md"))
    if case .unresolved = ChatLinkResolver.resolve(URL(string: "#summary")!, cwd: "/a") {} else { XCTFail("anchor") }
    if case .unresolved = ChatLinkResolver.resolve(URL(string: "C:/Users/x.txt")!, cwd: nil) {} else { XCTFail("drive letter") }
  }

  func testReportAssetsStayInsideTheReportFolder() {
    let html = """
    <img src="01.jpg"><img src='frames/02.jpg?v=1'><video poster="./03.jpg"></video>
    <a href="editorial.md#top">x</a><a href="https://x.com">x</a><a href="#beat-4">x</a>
    <img src="/etc/passwd"><img src="../../secret.txt"><img src="data:image/png;base64,AA">
    <img src="01.jpg"><script src="//cdn.example.com/a.js"></script><a href="sub/">dir</a>
    <img src="frames/../04.jpg"><img src="a%20b.png">
    """
    XCTAssertEqual(ChatHTMLAssets.relativeReferences(in: html),
                   ["01.jpg", "frames/02.jpg", "03.jpg", "editorial.md", "04.jpg", "a b.png"])
  }

  func testRemoteCopiesAreKeptApartPerChatAndFolder() {
    let base = URL(fileURLWithPath: "/tmp/cache")
    let a = ChatRemoteFileCache.directory(threadKey: "coding:1", remotePath: "/r/report/index.html", base: base)
    XCTAssertEqual(a, ChatRemoteFileCache.directory(threadKey: "coding:1", remotePath: "/r/report/01.jpg", base: base))
    XCTAssertNotEqual(a, ChatRemoteFileCache.directory(threadKey: "coding:2", remotePath: "/r/report/index.html", base: base))
    XCTAssertNotEqual(a, ChatRemoteFileCache.directory(threadKey: "coding:1", remotePath: "/r/other/index.html", base: base))
    XCTAssertEqual(ChatRemoteFileCache.safeFileName("../../x:y.html"), "x_y.html")
    XCTAssertEqual(ChatRemoteFileCache.safeFileName(".."), "file")
  }

  func testHubFileResponsesDecode() {
    let ok = FleetThreadFileResult.decode(Data(#"{"name":"index.html","mimeType":"text/html","contentBase64":"PGg+"}"#.utf8), statusCode: 200)
    XCTAssertEqual(ok.data, Data("<h>".utf8))
    XCTAssertEqual(ok.name, "index.html")
    let tooBig = FleetThreadFileResult.decode(Data(#"{"error":"evidence.zip is 37.0 MB","code":"too-large","size":38797312}"#.utf8), statusCode: 413)
    XCTAssertFalse(tooBig.ok)
    XCTAssertEqual(tooBig.status, "too-large")
    XCTAssertEqual(tooBig.detail, "evidence.zip is 37.0 MB")
    XCTAssertEqual(tooBig.size, 38797312)
    XCTAssertEqual(FleetThreadFileResult.decode(Data("<html>".utf8), statusCode: 502).status, "unavailable")
  }

  @MainActor
  func testRemoteReportIsCopiedWithItsImagesThenOpenedInTheBrowser() async throws {
    let cache = FileManager.default.temporaryDirectory.appendingPathComponent("chat-link-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: cache) }
    let opener = ChatLinkOpener()
    opener.cacheBase = cache
    opener.mode = { .defaultBrowser }
    opener.fileExists = { _ in false }
    var fetched: [String] = []
    opener.fetchRemoteFile = { _, path in
      fetched.append(path)
      switch (path as NSString).lastPathComponent {
      case "index.html":
        return FleetThreadFileResult(name: "index.html", mimeType: "text/html", data: Data(#"<img src="01.jpg"><img src="missing.jpg">"#.utf8), status: "ok")
      case "01.jpg":
        return FleetThreadFileResult(name: "01.jpg", mimeType: "image/jpeg", data: Data([1, 2, 3]), status: "ok")
      default:
        return .failure("not-found", "missing.jpg is not on this computer.")
      }
    }
    var opened: [URL] = []
    opener.openWithSystem = { url, _ in opened.append(url); return nil }

    let url = try link("[Open the competitive teardown](/home/dev/porto/research/index.html)")
    let context = ChatLinkContext(threadKey: "coding:chat_1", cwd: "/home/dev/porto", hostLabel: "BuildBot3")
    await opener.open(ChatLinkResolver.resolve(url, cwd: context.cwd, fileExists: { _ in false }), context: context)

    XCTAssertEqual(Set(fetched), ["/home/dev/porto/research/index.html", "/home/dev/porto/research/01.jpg", "/home/dev/porto/research/missing.jpg"])
    let page = try XCTUnwrap(opened.first)
    XCTAssertTrue(page.isFileURL)
    XCTAssertEqual(page.lastPathComponent, "index.html")
    XCTAssertEqual(try Data(contentsOf: page.deletingLastPathComponent().appendingPathComponent("01.jpg")), Data([1, 2, 3]))
    XCTAssertEqual(opener.notice?.isError, false)
    XCTAssertTrue(opener.notice?.text.contains("1 of its files") == true)
  }

  @MainActor
  func testFailuresBecomeNoticesNotFinderAlerts() async {
    let opener = ChatLinkOpener()
    opener.fileExists = { _ in false }
    var opened = 0
    opener.openWithSystem = { _, _ in opened += 1; return "The application can't be opened." }
    opener.fetchRemoteFile = { _, _ in .failure("too-large", "evidence.zip is 37.0 MB; files over 8.0 MB must be copied from that computer.") }

    await opener.open(.remoteFile(path: "/home/dev/porto/evidence.zip"), context: ChatLinkContext(threadKey: "coding:1", hostLabel: "BuildBot3"))
    XCTAssertEqual(opener.notice?.isError, true)
    XCTAssertEqual(opener.notice?.copyText, "/home/dev/porto/evidence.zip")
    XCTAssertTrue(opener.notice?.text.contains("37.0 MB") == true)
    XCTAssertEqual(opened, 0)

    await opener.open(.remoteFile(path: "/elsewhere/a.md"), context: .none)
    XCTAssertTrue(opener.notice?.text.contains("isn't on this Mac") == true)

    await opener.open(.localFile(URL(fileURLWithPath: "/tmp/a.weird")), context: .none)
    XCTAssertEqual(opened, 1)
    XCTAssertEqual(opener.notice?.revealURL, URL(fileURLWithPath: "/tmp/a.weird"))

    await opener.open(.unresolved("notes.md"), context: .none)
    XCTAssertEqual(opener.notice?.copyText, "notes.md")
  }

  @MainActor
  func testWebLinksFollowTheBrowserSetting() async {
    let opener = ChatLinkOpener()
    var system: [URL] = []
    var inApp: [URL] = []
    opener.openWithSystem = { url, _ in system.append(url); return nil }
    opener.showInApp = { inApp.append($0) }
    let web = URL(string: "https://example.com/a")!
    opener.mode = { .defaultBrowser }
    await opener.open(.web(web), context: .none)
    opener.mode = { .inApp }
    await opener.open(.web(web), context: .none)
    await opener.open(.localFile(URL(fileURLWithPath: "/tmp/report.html")), context: .none)
    XCTAssertEqual(system, [web])
    XCTAssertEqual(inApp, [web, URL(fileURLWithPath: "/tmp/report.html")])
    XCTAssertEqual(ChatLinkOpenMode.stored(UserDefaults(suiteName: "chat-link-\(UUID().uuidString)")!), .defaultBrowser)
  }
}
