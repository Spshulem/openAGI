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

  func testShouldAutoRestartRespectsStartupGraceAndExponentialBackoff() {
    // Alive child inside 120s startup grace period is never killed.
    XCTAssertFalse(AppState.shouldAutoRestart(
      consecutiveFailures: 6,
      processRunning: true,
      timeSinceLastRestart: 120,
      timeSinceLastSpawn: 90,
      backoffCount: 0
    ))
    // Alive child requires >= 5 consecutive failures.
    XCTAssertFalse(AppState.shouldAutoRestart(
      consecutiveFailures: 4,
      processRunning: true,
      timeSinceLastRestart: 120,
      timeSinceLastSpawn: 180,
      backoffCount: 0
    ))
    // Exponential backoff: 60s, 120s, 240s, 480s, capped at 600s.
    XCTAssertTrue(AppState.shouldAutoRestart(
      consecutiveFailures: 5,
      processRunning: true,
      timeSinceLastRestart: 61,
      timeSinceLastSpawn: 180,
      backoffCount: 0
    ))
    XCTAssertFalse(AppState.shouldAutoRestart(
      consecutiveFailures: 5,
      processRunning: true,
      timeSinceLastRestart: 100,
      timeSinceLastSpawn: 180,
      backoffCount: 1
    ))
    XCTAssertTrue(AppState.shouldAutoRestart(
      consecutiveFailures: 5,
      processRunning: true,
      timeSinceLastRestart: 121,
      timeSinceLastSpawn: 180,
      backoffCount: 1
    ))
    XCTAssertFalse(AppState.shouldAutoRestart(
      consecutiveFailures: 5,
      processRunning: true,
      timeSinceLastRestart: 599,
      timeSinceLastSpawn: 800,
      backoffCount: 4
    ))
    XCTAssertTrue(AppState.shouldAutoRestart(
      consecutiveFailures: 5,
      processRunning: true,
      timeSinceLastRestart: 601,
      timeSinceLastSpawn: 800,
      backoffCount: 4
    ))
    // Dead child recovers after 3 failures and 60s even within 120s of spawn.
    XCTAssertTrue(AppState.shouldAutoRestart(
      consecutiveFailures: 3,
      processRunning: false,
      timeSinceLastRestart: 61,
      timeSinceLastSpawn: 20,
      backoffCount: 2
    ))
  }

  func testShouldDisableLocalFleetSupervisorWhenConnectedToRemoteHub() {
    XCTAssertTrue(DaemonController.shouldDisableLocalFleetSupervisor(
      outreachRemoteURL: "https://hub.tailnet.ts.net:8443"
    ))
    XCTAssertTrue(DaemonController.shouldDisableLocalFleetSupervisor(
      outreachRemoteURL: "http://100.100.20.30:43210"
    ))
    XCTAssertFalse(DaemonController.shouldDisableLocalFleetSupervisor(
      outreachRemoteURL: "https://hub.tailnet.ts.net:8443",
      allowLocalOverride: true
    ))
    XCTAssertFalse(DaemonController.shouldDisableLocalFleetSupervisor(outreachRemoteURL: ""))
    XCTAssertFalse(DaemonController.shouldDisableLocalFleetSupervisor(outreachRemoteURL: "http://127.0.0.1:43210"))
    XCTAssertFalse(DaemonController.shouldDisableLocalFleetSupervisor(outreachRemoteURL: "http://localhost:43210"))
    XCTAssertFalse(DaemonController.shouldDisableLocalFleetSupervisor(outreachRemoteURL: "http://[::1]:43210"))
  }
}
