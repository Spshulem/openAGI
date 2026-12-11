import Foundation
import XCTest
@testable import OpenAGI

final class LaunchReadinessPairingTests: XCTestCase {
    private let credentials = Credentials(
        server: URL(string: "https://hub.example.ts.net:43210")!,
        nodeID: "mobile:launch-readiness-test",
        token: "synthetic-launch-token"
    )

    override func setUpWithError() throws {
        StubProtocol.failure = nil
        StubProtocol.handler = nil
        StubProtocol.lastRequest = nil
    }

    override func tearDownWithError() throws {
        StubProtocol.failure = nil
        StubProtocol.handler = nil
        StubProtocol.lastRequest = nil
    }

    private func makeClient() -> DaemonClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        return DaemonClient(
            server: credentials.server,
            nodeID: credentials.nodeID,
            token: credentials.token,
            session: URLSession(configuration: config)
        )
    }

    // MARK: - 1. DayOneBootstrapResult Foundation-only decoding & round-trip

    func testDayOneBootstrapResultDecodesFullAndPartialPayloads() throws {
        let fullJSON = Data(#"""
        {
          "ok": true,
          "discoveredRepos": 5,
          "addedProjects": 4,
          "pinnedCount": 3,
          "goalsSeeded": 3,
          "briefScheduleEnabled": true,
          "directRunnerEnabled": true
        }
        """#.utf8)

        let decoded = try ProtocolDecoder.json.decode(DayOneBootstrapResult.self, from: fullJSON)
        XCTAssertTrue(decoded.ok)
        XCTAssertEqual(decoded.discoveredRepos, 5)
        XCTAssertEqual(decoded.addedProjects, 4)
        XCTAssertEqual(decoded.pinnedCount, 3)
        XCTAssertEqual(decoded.goalsSeeded, 3)
        XCTAssertTrue(decoded.briefScheduleEnabled)
        XCTAssertTrue(decoded.directRunnerEnabled)
        XCTAssertEqual(
            decoded.summaryLine,
            "Mapped 5 repos · Pinned 3 projects · Seeded 3 goals · 3×/day Briefs scheduled"
        )

        // Round-trip Codable encoding (Widget-safe Foundation types).
        let encoded = try JSONEncoder().encode(decoded)
        let roundTripped = try JSONDecoder().decode(DayOneBootstrapResult.self, from: encoded)
        XCTAssertEqual(roundTripped, decoded)

        // Lenient partial payload defaults missing keys cleanly.
        let partial = try ProtocolDecoder.json.decode(DayOneBootstrapResult.self, from: Data(#"{"ok":true,"discoveredRepos":1}"#.utf8))
        XCTAssertTrue(partial.ok)
        XCTAssertEqual(partial.discoveredRepos, 1)
        XCTAssertEqual(partial.addedProjects, 0)
        XCTAssertEqual(partial.pinnedCount, 0)
        XCTAssertEqual(partial.goalsSeeded, 0)
        XCTAssertFalse(partial.briefScheduleEnabled)
        XCTAssertFalse(partial.directRunnerEnabled)
        XCTAssertEqual(partial.summaryLine, "Mapped 1 repo · Pinned 0 projects · Seeded 0 goals")
    }

    // MARK: - 2. Empty-Hub & unconfigured-Fleet detection after pairing

    func testEmptyHubDetectionIdentifiesWhenBootstrapShouldSurface() {
        // Fleet unconfigured (404/503) -> prompt user to bootstrap.
        XCTAssertTrue(
            DayOneBootstrapResult.needsBootstrap(
                fleetEnabled: nil,
                projectCount: nil,
                fleetUnconfiguredError: true
            )
        )

        // Fleet explicitly disabled -> prompt user to bootstrap.
        XCTAssertTrue(
            DayOneBootstrapResult.needsBootstrap(
                fleetEnabled: false,
                projectCount: 2,
                fleetUnconfiguredError: false
            )
        )

        // Fleet enabled, 0 projects mapped -> prompt user to bootstrap.
        XCTAssertTrue(
            DayOneBootstrapResult.needsBootstrap(
                fleetEnabled: true,
                projectCount: 0,
                fleetUnconfiguredError: false
            )
        )

        // Fleet enabled with active projects -> no bootstrap needed.
        XCTAssertFalse(
            DayOneBootstrapResult.needsBootstrap(
                fleetEnabled: true,
                projectCount: 3,
                fleetUnconfiguredError: false
            )
        )

        // Transiently unreachable / unknown -> do not falsely claim empty hub.
        XCTAssertFalse(
            DayOneBootstrapResult.needsBootstrap(
                fleetEnabled: nil,
                projectCount: nil,
                fleetUnconfiguredError: false
            )
        )
    }

    // MARK: - 3. DaemonClient.runDayOneBootstrap() POST /fleet/api/bootstrap

    func testDaemonClientRunDayOneBootstrapPostsToBootstrapRoute() async throws {
        let client = makeClient()
        let responsePayload = Data(#"""
        {
          "ok": true,
          "discoveredRepos": 4,
          "addedProjects": 4,
          "pinnedCount": 2,
          "goalsSeeded": 2,
          "briefScheduleEnabled": true,
          "directRunnerEnabled": true
        }
        """#.utf8)

        StubProtocol.handler = { req in
            (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, responsePayload)
        }

        let result = try await client.runDayOneBootstrap()
        let request = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(request.url?.path, "/fleet/api/bootstrap")
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(credentials.token)")
        XCTAssertEqual(result.discoveredRepos, 4)
        XCTAssertEqual(result.pinnedCount, 2)
        XCTAssertEqual(result.goalsSeeded, 2)
        XCTAssertTrue(result.briefScheduleEnabled)
        XCTAssertTrue(result.directRunnerEnabled)
    }
}
