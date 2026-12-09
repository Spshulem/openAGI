import Foundation
import XCTest
@testable import OpenAGI

@MainActor
final class DefaultAgentLocationTests: XCTestCase {

  private nonisolated static func decodeJSONBody(_ req: URLRequest) -> [String: Any]? {
    if let body = req.httpBody {
      return (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    }
    if let stream = req.httpBodyStream {
      stream.open()
      defer { stream.close() }
      var data = Data()
      var buffer = [UInt8](repeating: 0, count: 4096)
      while stream.hasBytesAvailable {
        let count = stream.read(&buffer, maxLength: buffer.count)
        if count > 0 { data.append(buffer, count: count) } else { break }
      }
      return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
    return nil
  }

  // MARK: - 1. FleetPreferences Decoding (present + omitted backward compatibility)

  func testFleetPreferencesDecodesDefaultAgentLocationAndHost() throws {
    let openagiJSON = """
    {
      "autoApprove": true,
      "cadence": "balanced",
      "defaultAgentLocation": "openagi",
      "defaultAgentHost": "spencer-mac"
    }
    """
    let openagiPrefs = try JSONDecoder().decode(FleetPreferences.self, from: Data(openagiJSON.utf8))
    XCTAssertEqual(openagiPrefs.defaultAgentLocation, "openagi")
    XCTAssertEqual(openagiPrefs.defaultAgentHost, "spencer-mac")
    XCTAssertEqual(openagiPrefs.effectiveDefaultAgentLocation, "openagi")

    let paseoJSON = """
    {
      "autoApprove": false,
      "defaultAgentLocation": "paseo",
      "defaultAgentHost": "node_linux_1"
    }
    """
    let paseoPrefs = try JSONDecoder().decode(FleetPreferences.self, from: Data(paseoJSON.utf8))
    XCTAssertEqual(paseoPrefs.defaultAgentLocation, "paseo")
    XCTAssertEqual(paseoPrefs.defaultAgentHost, "node_linux_1")
    XCTAssertEqual(paseoPrefs.effectiveDefaultAgentLocation, "paseo")

    let stateJSON = """
    {
      "mode": "propose",
      "enabled": true,
      "running": false,
      "preferences": {
        "defaultAgentLocation": "paseo",
        "defaultAgentHost": "spencer-mac"
      }
    }
    """
    let state = try JSONDecoder().decode(FleetState.self, from: Data(stateJSON.utf8))
    XCTAssertEqual(state.preferences?.defaultAgentLocation, "paseo")
    XCTAssertEqual(state.status.preferences?.defaultAgentLocation, "paseo")
    XCTAssertEqual(state.status.defaultAgentLocation, "paseo")
    XCTAssertEqual(state.status.defaultAgentHost, "spencer-mac")
  }

  func testFleetPreferencesBackwardCompatibleWhenOmitted() throws {
    let legacyJSON = """
    {
      "autoApprove": true,
      "mergePolicy": "manual_confirm",
      "cadence": "balanced"
    }
    """
    let prefs = try JSONDecoder().decode(FleetPreferences.self, from: Data(legacyJSON.utf8))
    XCTAssertNil(prefs.defaultAgentLocation)
    XCTAssertNil(prefs.defaultAgentHost)
    XCTAssertEqual(prefs.effectiveDefaultAgentLocation, "openagi")
    XCTAssertEqual(FleetPreferences.normalizedAgentLocation(nil), "openagi")
    XCTAssertEqual(FleetPreferences.normalizedAgentLocation(""), "openagi")
    XCTAssertEqual(FleetPreferences.normalizedAgentLocation("openagi"), "openagi")
    XCTAssertEqual(FleetPreferences.normalizedAgentLocation("paseo"), "paseo")
    XCTAssertEqual(FleetPreferences.normalizedAgentLocation("PASEO"), "paseo")
  }

  // MARK: - 2. FleetConsumer.updatePreferences POST /fleet/api/preferences

  func testFleetConsumerUpdatePreferencesPostsDefaultAgentLocationAndHost() async throws {
    var capturedRequest: URLRequest?
    let responseJSON = """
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
    """
    let consumer = FleetConsumer(
      send: { req in
        capturedRequest = req
        let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (Data(responseJSON.utf8), resp)
      },
      fetchState: { req in
        let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (Data("{}".utf8), resp)
      }
    )

    let ok = await consumer.updatePreferences(defaultAgentLocation: "paseo", defaultAgentHost: "spencer-mac")
    XCTAssertTrue(ok)
    let req = try XCTUnwrap(capturedRequest)
    XCTAssertEqual(req.httpMethod, "POST")
    XCTAssertEqual(req.url?.path, "/fleet/api/preferences")
    let body = try XCTUnwrap(Self.decodeJSONBody(req))
    XCTAssertEqual(body["defaultAgentLocation"] as? String, "paseo")
    XCTAssertEqual(body["defaultAgentHost"] as? String, "spencer-mac")
    XCTAssertEqual(consumer.status?.preferences?.defaultAgentLocation, "paseo")
    XCTAssertEqual(consumer.status?.preferences?.defaultAgentHost, "spencer-mac")
  }

  // MARK: - 3. FleetConsumer.startWorkspaceSession location payload encoding

  func testStartWorkspaceSessionEncodesLocationInPayload() async throws {
    var capturedBodies: [[String: Any]] = []
    let startRespJSON = """
    {
      "session": { "threadKey": "openagi:thread_1" },
      "state": {
        "mode": "propose",
        "enabled": true,
        "running": false,
        "preferences": { "defaultAgentLocation": "openagi" }
      }
    }
    """
    let consumer = FleetConsumer(
      fetchDetail: { req in
        let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (Data("{\"thread\":{\"key\":\"openagi:thread_1\"}}".utf8), resp)
      },
      send: { req in
        if let body = Self.decodeJSONBody(req) {
          capturedBodies.append(body)
        }
        let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (Data(startRespJSON.utf8), resp)
      },
      fetchState: { req in
        let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        return (Data("{}".utf8), resp)
      }
    )

    let openagiRes = await consumer.startWorkspaceSession(
      workspace: "openAGI",
      cwd: "/tmp/repo",
      title: "Native run",
      model: "gpt-6.2-sol",
      effort: "medium",
      prompt: "Run tests natively",
      location: "openagi"
    )
    XCTAssertTrue(openagiRes.ok)
    XCTAssertEqual(openagiRes.message, "Started OpenAGI session.")

    let paseoRes = await consumer.startWorkspaceSession(
      workspace: "openAGI",
      cwd: "/tmp/repo",
      title: "Paseo run",
      model: "gpt-6.2-sol",
      effort: "high",
      prompt: "Run tests in Paseo",
      location: "paseo"
    )
    XCTAssertTrue(paseoRes.ok)
    XCTAssertEqual(paseoRes.message, "Started Paseo session.")

    let defaultRes = await consumer.startWorkspaceSession(
      workspace: "openAGI",
      cwd: "/tmp/repo",
      title: nil,
      model: "gpt-6.2-sol",
      effort: "medium",
      prompt: "Use hub default location",
      location: nil
    )
    XCTAssertTrue(defaultRes.ok)

    XCTAssertEqual(capturedBodies.count, 3)
    XCTAssertEqual(capturedBodies[0]["location"] as? String, "openagi")
    XCTAssertEqual(capturedBodies[1]["location"] as? String, "paseo")
    XCTAssertNil(capturedBodies[2]["location"])
  }
}
