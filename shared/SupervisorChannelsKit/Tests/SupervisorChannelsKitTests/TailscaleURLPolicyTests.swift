import Foundation
import XCTest
@testable import SupervisorChannelsKit

final class TailscaleURLPolicyTests: XCTestCase {
    func testAllowsHTTPSForAnyHost() {
        XCTAssertTrue(TailscaleURLPolicy.isAllowedPreviewURLString("https://github.com/org/repo/pull/1"))
        XCTAssertTrue(TailscaleURLPolicy.isAllowedPreviewURLString("https://preview.example.com/app"))
    }

    func testAllowsHTTPOnlyForTailscaleHosts() {
        XCTAssertTrue(TailscaleURLPolicy.isAllowedPreviewURLString("http://100.64.0.1:8080/listen.html"))
        XCTAssertTrue(TailscaleURLPolicy.isAllowedPreviewURLString("http://100.100.20.30:8793/listen.html"))
        XCTAssertTrue(TailscaleURLPolicy.isAllowedPreviewURLString("http://100.127.255.254:3000/gallery"))
        XCTAssertTrue(TailscaleURLPolicy.isAllowedPreviewURLString("http://build-host.tail1234.ts.net:8791/abc/"))
    }

    func testRejectsPlainHTTPOutsideTailscale() {
        XCTAssertFalse(TailscaleURLPolicy.isAllowedPreviewURLString("http://100.63.255.255:8080/x"))
        XCTAssertFalse(TailscaleURLPolicy.isAllowedPreviewURLString("http://100.128.0.1:8080/x"))
        XCTAssertFalse(TailscaleURLPolicy.isAllowedPreviewURLString("http://example.com/preview"))
        XCTAssertFalse(TailscaleURLPolicy.isAllowedPreviewURLString("http://ts.net/nope"))
        XCTAssertFalse(TailscaleURLPolicy.isAllowedPreviewURLString("javascript:alert(1)"))
        XCTAssertFalse(TailscaleURLPolicy.isAllowedPreviewURLString("/api/media/med_0123456789abcdef?mt=1735363602000.sig"))
    }

    func testAllowsScopedMediaQueryParamsOverTailscaleAndHTTPS() {
        XCTAssertTrue(TailscaleURLPolicy.isAllowedPreviewURLString(
            "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_0123456789abcdef?mt=1735363602000.deadbeef"
        ))
        XCTAssertTrue(TailscaleURLPolicy.isAllowedPreviewURLString(
            "http://100.117.20.46:43210/api/media/med_0123456789abcdef?mt=1735363602000.deadbeef"
        ))
        XCTAssertTrue(TailscaleURLPolicy.isAllowedPreviewURLString(
            "https://hub.example.com/api/media/med_0123456789abcdef?mt=1735363602000.deadbeef"
        ))
    }

    func testResolveAndValidatePreviewURLResolvesRelativePathsSafely() throws {
        let tailscaleBase = try XCTUnwrap(URL(string: "http://buildbot3.tailfc2f1c.ts.net:43210/fleet"))
        let httpsBase = try XCTUnwrap(URL(string: "https://hub.example.com"))
        let unsafeHttpBase = try XCTUnwrap(URL(string: "http://example.com:43210"))

        XCTAssertEqual(
            TailscaleURLPolicy.resolveAndValidatePreviewURL(
                "/api/media/med_0123456789abcdef?mt=1735363602000.sig",
                relativeTo: tailscaleBase
            )?.absoluteString,
            "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_0123456789abcdef?mt=1735363602000.sig"
        )
        XCTAssertEqual(
            TailscaleURLPolicy.resolveAndValidatePreviewURL(
                "/api/media/med_0123456789abcdef?mt=1735363602000.sig",
                relativeTo: httpsBase
            )?.absoluteString,
            "https://hub.example.com/api/media/med_0123456789abcdef?mt=1735363602000.sig"
        )
        XCTAssertNil(
            TailscaleURLPolicy.resolveAndValidatePreviewURL(
                "/api/media/med_0123456789abcdef?mt=1735363602000.sig",
                relativeTo: nil
            )
        )
        XCTAssertNil(
            TailscaleURLPolicy.resolveAndValidatePreviewURL(
                "/api/media/med_0123456789abcdef?mt=1735363602000.sig",
                relativeTo: unsafeHttpBase
            )
        )
        XCTAssertNil(
            TailscaleURLPolicy.resolveAndValidatePreviewURL(
                "//evil.example.com/api/media/med_1",
                relativeTo: httpsBase
            )
        )
        XCTAssertNil(
            TailscaleURLPolicy.resolveAndValidatePreviewURL(
                "http://example.com/api/media/med_1",
                relativeTo: tailscaleBase
            )
        )
    }
}
