import AppKit
import Foundation
import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

/// Stub URLProtocol for testing `runQueuedInParallel` 404 responses (outdated hub
/// vs actual `queue_item_not_found`) and `POST /message` with `parallel: true`.
final class ParallelLaneStubProtocol: URLProtocol {
  static let lock = NSLock()
  static var runParallelStatus = 404
  static var runParallelBody = #"{"error":"route_not_found"}"#
  static var capturedMessagePayloads: [[String: Any]] = []
  static var items: [[String: Any]] = []

  static func reset() {
    lock.withLock {
      runParallelStatus = 404
      runParallelBody = #"{"error":"route_not_found"}"#
      capturedMessagePayloads = []
      items = []
    }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  private func respond(_ status: Int, _ body: String, type: String = "application/json") {
    let resp = HTTPURLResponse(
      url: request.url!,
      statusCode: status,
      httpVersion: nil,
      headerFields: ["Content-Type": type]
    )!
    client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }

  private func jsonBody() -> [String: Any] {
    var data = request.httpBody ?? Data()
    if let stream = request.httpBodyStream {
      stream.open(); defer { stream.close() }
      var buf = [UInt8](repeating: 0, count: 4096)
      while stream.hasBytesAvailable {
        let n = stream.read(&buf, maxLength: buf.count)
        if n <= 0 { break }
        data.append(buf, count: n)
      }
    }
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
  }

  override func startLoading() {
    let path = request.url?.path ?? ""
    if path == "/conversations/supervisor/messages" {
      let currentItems = Self.lock.withLock { Self.items }
      let payload: [String: Any] = [
        "messages": [],
        "queue": ["revision": 1, "items": currentItems]
      ]
      let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
      respond(200, String(data: data, encoding: .utf8) ?? "{}")
      return
    }
    if path.hasSuffix("/run-parallel") {
      let (status, body) = Self.lock.withLock { (Self.runParallelStatus, Self.runParallelBody) }
      respond(status, body)
      return
    }
    if path == "/message" {
      let body = jsonBody()
      Self.lock.withLock { Self.capturedMessagePayloads.append(body) }
      respond(200, "event: final\ndata: {\"reply\":\"Parallel ok\"}\n\n", type: "text/event-stream")
      return
    }
    if path == "/tasks" {
      respond(200, #"{"tasks":[]}"#)
      return
    }
    respond(200, "{}")
  }
}

@MainActor
final class WorkbenchParityTests: XCTestCase {
  override func setUp() {
    ParallelLaneStubProtocol.reset()
  }

  override func tearDown() {
    ParallelLaneStubProtocol.reset()
  }

  // MARK: - 1. runParallel 404 outdated-hub vs queue_item_not_found

  func testRunParallelGeneric404ShowsHubUpdateMessage() {
    let genericNotFound = SharedSupervisorClient.queueRefusal(
      path: "/conversations/supervisor/queue/mac-12345678/run-parallel",
      status: 404,
      data: Data(#"{"error":"route_not_found","message":"Not found"}"#.utf8)
    )
    XCTAssertEqual(genericNotFound?.code, HubQueueRefused.parallelHubOutdatedCode)
    XCTAssertEqual(
      genericNotFound?.displayMessage,
      "Hub needs v0.0.118+ for parallel lanes — update your main host"
    )

    let emptyBody404 = SharedSupervisorClient.queueRefusal(
      path: "/conversations/supervisor/queue/mac-12345678/run-parallel",
      status: 404,
      data: Data()
    )
    XCTAssertEqual(
      emptyBody404?.displayMessage,
      "Hub needs v0.0.118+ for parallel lanes — update your main host"
    )
  }

  func testRunParallelQueueItemNotFound404MapsToAlreadySent() {
    let missingItem = SharedSupervisorClient.queueRefusal(
      path: "/conversations/supervisor/queue/mac-12345678/run-parallel",
      status: 404,
      data: Data(#"{"error":"queue_item_not_found"}"#.utf8)
    )
    XCTAssertEqual(missingItem?.code, "already_sent")
    XCTAssertEqual(
      missingItem?.displayMessage,
      "This message was already sent, so it can't be changed."
    )
  }

  func testRunQueuedInParallelEndToEndDisplaysOutdatedHubAndMissingItemErrors() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [ParallelLaneStubProtocol.self]
    let defaults = UserDefaults(suiteName: "parallel-404-\(UUID().uuidString)")!
    let client = SharedSupervisorClient(
      testSession: URLSession(configuration: config),
      baseURL: URL(string: "http://daemon.test:43210")!,
      token: "synthetic",
      preferences: defaults
    )

    ParallelLaneStubProtocol.lock.withLock {
      ParallelLaneStubProtocol.items = [
        [
          "requestId": "req-running-1",
          "text": "Active turn",
          "source": ["device": "owner", "name": "Mac"],
          "mine": true,
          "state": "running",
          "position": 0,
          "revision": 1
        ],
        [
          "requestId": "req-queued-01",
          "text": "Run me in parallel",
          "source": ["device": "owner", "name": "Mac"],
          "mine": true,
          "state": "queued",
          "position": 1,
          "revision": 1
        ]
      ]
      ParallelLaneStubProtocol.runParallelStatus = 404
      ParallelLaneStubProtocol.runParallelBody = #"{"error":"not_found"}"#
    }

    await client.refreshMessages()
    let queued = try XCTUnwrap(client.queuedMessages.first)
    await client.runQueuedInParallel(id: queued.id)
    XCTAssertEqual(
      client.queuedMessages.first?.origin?.error,
      "Hub needs v0.0.118+ for parallel lanes — update your main host"
    )

    ParallelLaneStubProtocol.lock.withLock {
      ParallelLaneStubProtocol.runParallelStatus = 404
      ParallelLaneStubProtocol.runParallelBody = #"{"error":"queue_item_not_found"}"#
    }
    let queuedAgain = try XCTUnwrap(client.queuedMessages.first)
    await client.runQueuedInParallel(id: queuedAgain.id)
    XCTAssertEqual(
      client.queuedMessages.first?.origin?.error,
      "This message was already sent, so it can't be changed."
    )
  }

  func testBuildMessagePayloadAndBusySendIncludeParallelFlag() async throws {
    let payloadWithTrue = SharedSupervisorClient.buildMessagePayload(text: "Hello", parallel: true)
    XCTAssertEqual(payloadWithTrue["parallel"] as? Bool, true)

    let payloadWithFalse = SharedSupervisorClient.buildMessagePayload(text: "Hello", parallel: false)
    XCTAssertEqual(payloadWithFalse["parallel"] as? Bool, false)

    let payloadDefault = SharedSupervisorClient.buildMessagePayload(text: "Hello")
    XCTAssertNil(payloadDefault["parallel"])

    // When busy and parallel: true is requested, POST /message is dispatched with parallel: true.
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [ParallelLaneStubProtocol.self]
    let defaults = UserDefaults(suiteName: "parallel-send-\(UUID().uuidString)")!
    let client = SharedSupervisorClient(
      testSession: URLSession(configuration: config),
      baseURL: URL(string: "http://daemon.test:43210")!,
      token: "synthetic",
      preferences: defaults
    )
    ParallelLaneStubProtocol.lock.withLock {
      ParallelLaneStubProtocol.items = [
        [
          "requestId": "req-running-2",
          "text": "Primary running",
          "source": ["device": "owner", "name": "Mac"],
          "mine": true,
          "state": "running",
          "position": 0,
          "revision": 1
        ]
      ]
    }
    await client.refreshMessages()
    XCTAssertTrue(client.isBusy)
    XCTAssertTrue(client.parallelDefault, "Parallel mode defaults to true")

    let ok = await client.sendMessage("Side question", parallel: true)
    XCTAssertTrue(ok)
    let sent = ParallelLaneStubProtocol.lock.withLock { ParallelLaneStubProtocol.capturedMessagePayloads }
    XCTAssertEqual(sent.count, 1)
    XCTAssertEqual(sent.first?["parallel"] as? Bool, true)
    XCTAssertEqual(sent.first?["text"] as? String, "Side question")
  }

  // MARK: - 2. FleetConsumer LRU details cache bound

  func testFleetConsumerDetailsCacheEnforcesLRUBoundAndProtectsPinnedAndOpenThreads() async throws {
    let consumer = FleetConsumer(
      fetchDetail: { request in
        let rawKey = request.url!.lastPathComponent.removingPercentEncoding ?? request.url!.lastPathComponent
        let body = #"{"thread":{"key":"\#(rawKey)","title":"Thread \#(rawKey)","conversation":{"messages":[{"role":"assistant","text":"Hi from \#(rawKey)"}]}}}"#
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
      },
      maxCachedDetails: 3
    )

    // Pin t0 so it must survive eviction; load t0, t1, t2, t3, t4.
    consumer.pinnedDetailKeys = ["paseo:t0"]
    await consumer.loadDetail("paseo:t0")
    await consumer.loadDetail("paseo:t1")
    await consumer.loadDetail("paseo:t2")
    XCTAssertEqual(consumer.details.count, 3)

    // Touch t1 so t2 becomes the oldest non-protected entry.
    consumer.touchDetail("paseo:t1")
    await consumer.loadDetail("paseo:t3")

    XCTAssertEqual(consumer.details.count, 3)
    XCTAssertNotNil(consumer.details["paseo:t0"], "pinned thread stays cached")
    XCTAssertNotNil(consumer.details["paseo:t1"], "recently touched thread stays cached")
    XCTAssertNil(consumer.details["paseo:t2"], "least recently used thread is evicted")
    XCTAssertNotNil(consumer.details["paseo:t3"], "newly loaded thread is cached")
  }

  func testFleetConsumerDefaultDetailsCacheCapIs40() async {
    let consumer = FleetConsumer(fetchDetail: { request in
      let rawKey = request.url!.lastPathComponent.removingPercentEncoding ?? request.url!.lastPathComponent
      let body = #"{"thread":{"key":"\#(rawKey)","title":"T"}}"#
      return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    })
    XCTAssertEqual(consumer.maxCachedDetails, 40)
    for i in 0..<50 {
      await consumer.loadDetail("paseo:thread-\(i)")
    }
    XCTAssertEqual(consumer.details.count, 40)
    XCTAssertNil(consumer.details["paseo:thread-0"], "oldest entries evicted beyond 40")
    XCTAssertNotNil(consumer.details["paseo:thread-49"], "newest entries retained")
  }

  // MARK: - 3. FleetSessionSettings decoding (nested & flat, contextUsage)

  func testFleetSessionSettingsDecodesNestedPaseoShapeAndContextUsage() throws {
    let json = """
    {
      "settings": {
        "status": "ready",
        "provider": "openai",
        "serverId": "srv_main",
        "agentId": "agent_42",
        "targetFingerprint": "fp_abc123",
        "current": {
          "model": "gpt-5.4",
          "reasoningEffort": "high",
          "permissions": "full_access",
          "serviceTier": "fast"
        },
        "supported": {
          "model": [
            {"id": "gpt-5.4", "label": "GPT-5.4", "selectable": true},
            {"id": "gpt-5.4-mini", "label": "GPT-5.4 Mini", "selectable": true}
          ],
          "reasoningEffort": [
            {"id": "low", "label": "Low"},
            {"id": "high", "label": "High"},
            {"id": "max", "label": "Max"}
          ],
          "permissions": [
            {"id": "full_access", "label": "Full access"},
            {"id": "auto", "label": "Auto"},
            {"id": "read_only", "label": "Read-only"}
          ]
        },
        "contextUsage": {
          "usedTokens": 64000,
          "maxTokens": 200000
        },
        "takesEffect": "The next turn uses the confirmed settings."
      }
    }
    """
    let resp = try XCTUnwrap(FleetSessionSettings.decodeResponse(Data(json.utf8)))
    let s = try XCTUnwrap(resp.settings)
    XCTAssertEqual(s.status, "ready")
    XCTAssertEqual(s.provider, "openai")
    XCTAssertEqual(s.targetFingerprint, "fp_abc123")
    XCTAssertEqual(s.model, "gpt-5.4")
    XCTAssertEqual(s.reasoningEffort, "high")
    XCTAssertEqual(s.permissions, "full_access")
    XCTAssertEqual(s.serviceTier, "fast")
    XCTAssertEqual(s.availableModels.map(\.id), ["gpt-5.4", "gpt-5.4-mini"])
    XCTAssertEqual(s.availableEfforts.map(\.id), ["low", "high", "max"])
    XCTAssertEqual(s.availablePermissions.map(\.id), ["full_access", "auto", "read_only"])
    XCTAssertEqual(s.contextUsage?.usedTokens, 64_000)
    XCTAssertEqual(s.contextUsage?.maxTokens, 200_000)
    XCTAssertEqual(s.contextUsage?.percentInt, 32)
    XCTAssertEqual(s.contextUsage?.tooltipText, "32% context used · 64k / 200k tokens")
  }

  func testFleetSessionSettingsDecodesFlatFallbackShapeAndPercent() throws {
    let json = """
    {
      "model": "claude-opus-4-7",
      "reasoningEffort": "max",
      "permissions": "plan",
      "availableModels": ["claude-opus-4-7", "claude-sonnet-4-6"],
      "contextPercent": 78.5
    }
    """
    let resp = try XCTUnwrap(FleetSessionSettings.decodeResponse(Data(json.utf8)))
    let s = try XCTUnwrap(resp.settings)
    XCTAssertEqual(s.model, "claude-opus-4-7")
    XCTAssertEqual(s.reasoningEffort, "max")
    XCTAssertEqual(s.permissions, "plan")
    XCTAssertEqual(s.availableModels.map(\.id), ["claude-opus-4-7", "claude-sonnet-4-6"])
    XCTAssertEqual(s.contextUsage?.percentInt, 79)
  }

  func testFleetConsumerLoadAndUpdateSessionSettings() async throws {
    var postedBody: [String: Any]?
    let consumer = FleetConsumer(
      fetchDetail: { request in
        XCTAssertTrue(request.url!.path.hasSuffix("/settings"))
        let body = #"{"settings":{"targetFingerprint":"fp_1","current":{"model":"gpt-5.4","reasoningEffort":"medium","permissions":"auto"}}}"#
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
      },
      send: { request in
        if let raw = request.httpBody {
          postedBody = try? JSONSerialization.jsonObject(with: raw) as? [String: Any]
        }
        let body = #"{"detail":"Updated model.","settings":{"targetFingerprint":"fp_2","current":{"model":"claude-opus-4-7","reasoningEffort":"high","permissions":"full_access"}}}"#
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
      }
    )

    let loaded = await consumer.loadSessionSettings("paseo:srv.a1")
    XCTAssertEqual(loaded?.model, "gpt-5.4")
    XCTAssertEqual(loaded?.reasoningEffort, "medium")

    let note = await consumer.updateSessionSettings(
      "paseo:srv.a1",
      model: "claude-opus-4-7",
      reasoningEffort: "high",
      permissions: "full_access"
    )
    XCTAssertFalse(note.isError)
    XCTAssertEqual(postedBody?["confirmed"] as? Bool, true)
    XCTAssertEqual(postedBody?["expectedFingerprint"] as? String, "fp_1")
    XCTAssertEqual(postedBody?["model"] as? String, "claude-opus-4-7")
    XCTAssertEqual(postedBody?["reasoningEffort"] as? String, "high")
    XCTAssertEqual(postedBody?["permissions"] as? String, "full_access")
    XCTAssertEqual(consumer.sessionSettings["paseo:srv.a1"]?.model, "claude-opus-4-7")
    XCTAssertEqual(consumer.sessionSettings["paseo:srv.a1"]?.targetFingerprint, "fp_2")
  }

  // MARK: - 4. Image Attachment Memory Optimization + Command-K Simple/Deep & Quick Actions

  func testWorkspaceImageAttachmentPreviewUsesDownscaledThumbnail() throws {
    let large = NSImage(size: NSSize(width: 1200, height: 900))
    large.lockFocus()
    NSColor.systemGreen.setFill()
    NSRect(x: 0, y: 0, width: 1200, height: 900).fill()
    large.unlockFocus()

    let att = try XCTUnwrap(WorkspaceImageAttachment.encode(large, name: "big.png"))
    XCTAssertLessThanOrEqual(max(att.preview.size.width, att.preview.size.height), 140,
                             "preview NSImage should hold downscaled thumbnail, not full Retina bitmap")
  }

  func testCommandKSimpleModeSkipsHubAndQuickActionsMatch() async {
    var hubCalls = 0
    let model = FleetSearchPaletteModel(searcher: { _ in
      hubCalls += 1
      return .hits([], partial: false)
    }, debounceNanoseconds: 0)

    model.setCandidates(
      projects: [FleetSearchProjectCandidate(name: "openAGI")],
      threads: [],
      quickActions: FleetSearchQuickAction.allCases,
      projectOf: { $0.workspace }
    )
    model.searchMode = .simple
    model.handle(.commandK(fieldFocused: false))
    model.query = "conductor"
    try? await Task.sleep(nanoseconds: 50_000_000)

    XCTAssertEqual(hubCalls, 0, "Simple mode stays local and never calls the hub")
    XCTAssertTrue(model.results.contains { $0.destination == .action(.importHistory) })

    model.query = "hosts"
    XCTAssertTrue(model.results.contains { $0.destination == .action(.openHosts) })

    model.query = "schedules"
    XCTAssertTrue(model.results.contains { $0.destination == .action(.openSchedules) })
  }
}
