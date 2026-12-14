import XCTest
@testable import OpenAGI

final class DaemonHealthTests: XCTestCase {
  func testLivenessDoesNotDependOnDetailedStatusOrAcceptAnUnrelatedListener() throws {
    let url = try XCTUnwrap(URL(string: "http://127.0.0.1:43210/health"))
    func healthy(_ body: String, status: Int = 200) throws -> Bool {
      let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status,
        httpVersion: nil, headerFields: nil))
      return DaemonController.isHealthy(Data(body.utf8), response: response)
    }
    XCTAssertTrue(try healthy(#"{"ok":true,"firstRun":false}"#))
    XCTAssertTrue(try healthy(#"{"ok":true,"status":{"memory":"unknown"}}"#))
    XCTAssertFalse(try healthy(#"{"ok":false}"#))
    XCTAssertFalse(try healthy(#"{"ok":true}"#, status: 503))
    XCTAssertFalse(try healthy("<html>Sign in</html>"))
  }
}
