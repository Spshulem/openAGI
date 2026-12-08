import XCTest
@testable import SupervisorChannelsKit

final class GitHubPRLinkTests: XCTestCase {
    func testOwnerRepoHashNumberResolvesToGitHubPullURL() {
        let url = GitHubPRLink.url(fromRef: "Spshulem/openAGI#10839")
        XCTAssertEqual(url?.absoluteString, "https://github.com/Spshulem/openAGI/pull/10839")
    }

    func testShortHashNumberWithFallbackRepoResolvesToGitHubPullURL() {
        let url = GitHubPRLink.url(fromRef: "#10839", fallbackRepo: "acme/atlas")
        XCTAssertEqual(url?.absoluteString, "https://github.com/acme/atlas/pull/10839")

        let bare = GitHubPRLink.url(fromRef: "412", fallbackRepo: "https://github.com/acme/atlas.git")
        XCTAssertEqual(bare?.absoluteString, "https://github.com/acme/atlas/pull/412")
    }

    func testExplicitURLTakesPrecedenceWhenValid() {
        let url = GitHubPRLink.url(
            fromRef: "#99",
            fallbackRepo: "other/repo",
            explicitURL: "https://github.com/acme/atlas/pull/412"
        )
        XCTAssertEqual(url?.absoluteString, "https://github.com/acme/atlas/pull/412")
    }

    func testInvalidOrUnsafeInputsReturnNil() {
        XCTAssertNil(GitHubPRLink.url(fromRef: "#10839", fallbackRepo: nil))
        XCTAssertNil(GitHubPRLink.url(fromRef: "javascript:alert(1)"))
        XCTAssertNil(GitHubPRLink.url(fromRef: "../etc/passwd#1"))
        XCTAssertNil(GitHubPRLink.url(fromRef: "acme/atlas#0"))
        XCTAssertNil(GitHubPRLink.url(fromRef: nil, explicitURL: "http://github.com/acme/atlas/pull/12"))
        XCTAssertNil(GitHubPRLink.url(fromRef: nil, explicitURL: "https://evil.example/acme/atlas/pull/12"))
    }

    func testMarkdownHelperFormatsClickableLinkOrPlainFallback() {
        XCTAssertEqual(
            GitHubPRLink.markdown(ref: "acme/atlas#412"),
            "Pull request [acme/atlas#412](https://github.com/acme/atlas/pull/412)"
        )
        XCTAssertEqual(
            GitHubPRLink.markdown(ref: "#412", fallbackRepo: nil),
            "Pull request #412"
        )
    }

    func testCachedISO8601ParserHandlesFractionalAndPlainTimestamps() {
        XCTAssertNotNil(CachedISO8601Parser.parse("2026-10-14T15:05:00.123Z"))
        XCTAssertNotNil(CachedISO8601Parser.parse("2026-10-14T15:05:00Z"))
        XCTAssertNil(CachedISO8601Parser.parse(""))
        XCTAssertNil(CachedISO8601Parser.parse("not-a-date"))
    }
}
