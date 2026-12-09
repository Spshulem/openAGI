import Foundation
import os
import XCTest
@testable import OpenAGI

final class DefaultAgentLocationTests: XCTestCase {
    override func setUp() {
        super.setUp()
        StubProtocol.failure = nil
        StubProtocol.handler = nil
    }

    override func tearDown() {
        StubProtocol.failure = nil
        StubProtocol.handler = nil
        super.tearDown()
    }

    private func makeClient() -> DaemonClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        return DaemonClient(
            server: URL(string: "http://mac.tail1234.ts.net:43210")!,
            nodeID: "mobile:location-test",
            token: String(repeating: "s", count: 43),
            session: URLSession(configuration: config)
        )
    }

    // MARK: - 1. SupervisorPreferences Decoding (present + omitted backward compatibility)

    func testSupervisorPreferencesDecodesDefaultAgentLocationAndHost() throws {
        let openagiJSON = """
        {
          "autoApprove": true,
          "cadence": "balanced",
          "defaultAgentLocation": "openagi",
          "defaultAgentHost": "spencer-mac"
        }
        """
        let openagi = try ProtocolDecoder.json.decode(SupervisorPreferences.self, from: Data(openagiJSON.utf8))
        XCTAssertEqual(openagi.defaultAgentLocation, "openagi")
        XCTAssertEqual(openagi.defaultAgentHost, "spencer-mac")

        let paseoJSON = """
        {
          "autoApprove": false,
          "cadence": "detailed",
          "defaultAgentLocation": "paseo",
          "defaultAgentHost": "node_linux_2"
        }
        """
        let paseo = try ProtocolDecoder.json.decode(SupervisorPreferences.self, from: Data(paseoJSON.utf8))
        XCTAssertEqual(paseo.defaultAgentLocation, "paseo")
        XCTAssertEqual(paseo.defaultAgentHost, "node_linux_2")
    }

    func testSupervisorPreferencesBackwardCompatibleWhenOmitted() throws {
        let legacyJSON = """
        {
          "autoApprove": true,
          "mergePolicy": "manual_confirm",
          "cadence": "balanced",
          "autoSlices": []
        }
        """
        let legacy = try ProtocolDecoder.json.decode(SupervisorPreferences.self, from: Data(legacyJSON.utf8))
        XCTAssertEqual(legacy.defaultAgentLocation, "openagi")
        XCTAssertNil(legacy.defaultAgentHost)

        let unknownJSON = """
        {
          "defaultAgentLocation": "unknown_runner",
          "defaultAgentHost": "   "
        }
        """
        let unknown = try ProtocolDecoder.json.decode(SupervisorPreferences.self, from: Data(unknownJSON.utf8))
        XCTAssertEqual(unknown.defaultAgentLocation, "openagi")
        XCTAssertNil(unknown.defaultAgentHost)
    }

    // MARK: - 2. DaemonClient.fleetUpdatePreferences POST payload

    func testDaemonClientFleetUpdatePreferencesEncodesDefaultAgentLocationAndHost() async throws {
        let capturedBody = OSAllocatedUnfairLock<Data?>(initialState: nil)
        let responsePayload = Data("""
        {
          "ok": true,
          "state": {
            "mode": "propose",
            "enabled": true,
            "running": false,
            "preferences": {
              "defaultAgentLocation": "paseo",
              "defaultAgentHost": "spencer-mac"
            }
          }
        }
        """.utf8)
        StubProtocol.handler = { req in
            let bodyData: Data? = req.httpBody ?? req.httpBodyStream.map { stream in
                stream.open()
                defer { stream.close() }
                var data = Data()
                var buffer = [UInt8](repeating: 0, count: 4096)
                while stream.hasBytesAvailable {
                    let count = stream.read(&buffer, maxLength: buffer.count)
                    if count > 0 { data.append(buffer, count: count) } else { break }
                }
                return data
            }
            capturedBody.withLock { $0 = bodyData }
            return (
                HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                responsePayload
            )
        }

        let state = try await makeClient().fleetUpdatePreferences(
            defaultAgentLocation: "paseo",
            defaultAgentHost: "spencer-mac"
        )
        let req = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.url?.path, "/fleet/api/preferences")

        let bodyData = try XCTUnwrap(capturedBody.withLock { $0 })
        let json = try XCTUnwrap(try JSONSerialization.jsonObject(with: bodyData) as? [String: Any])
        XCTAssertEqual(json["defaultAgentLocation"] as? String, "paseo")
        XCTAssertEqual(json["defaultAgentHost"] as? String, "spencer-mac")
        XCTAssertEqual(state.preferences?.defaultAgentLocation, "paseo")
        XCTAssertEqual(state.preferences?.defaultAgentHost, "spencer-mac")

        // Omitting defaultAgentLocation / defaultAgentHost keeps them out of the PATCH body.
        _ = try await makeClient().fleetUpdatePreferences(cadence: "quiet_until_ready")
        let bodyData2 = try XCTUnwrap(capturedBody.withLock { $0 })
        let json2 = try XCTUnwrap(try JSONSerialization.jsonObject(with: bodyData2) as? [String: Any])
        XCTAssertEqual(json2["cadence"] as? String, "quiet_until_ready")
        XCTAssertNil(json2["defaultAgentLocation"])
        XCTAssertNil(json2["defaultAgentHost"])
    }
}
