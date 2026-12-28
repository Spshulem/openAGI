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
    }
}
