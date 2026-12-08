import Foundation
import Observation
import XCTest
import os
@testable import OpenAGI

private final class ResilienceStubProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest) -> Result<(HTTPURLResponse, Data), Error>)?
    nonisolated(unsafe) static var lastRequest: URLRequest?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lastRequest = request
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        switch handler(request) {
        case .success(let (response, data)):
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        case .failure(let error):
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class ConnectionResilienceTests: XCTestCase {
    private var directory: URL!
    private let credentials = Credentials(
        server: URL(string: "https://mac.tail1234.ts.net:43210")!,
        nodeID: "mobile:resilience-test",
        token: String(repeating: "r", count: 43)
    )

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        ResilienceStubProtocol.handler = nil
        ResilienceStubProtocol.lastRequest = nil
    }

    override func tearDownWithError() throws {
        ResilienceStubProtocol.handler = nil
        ResilienceStubProtocol.lastRequest = nil
        try FileManager.default.removeItem(at: directory)
    }

    private func makeClient() -> DaemonClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ResilienceStubProtocol.self]
        return DaemonClient(
            server: credentials.server,
            nodeID: credentials.nodeID,
            token: credentials.token,
            session: URLSession(configuration: config)
        )
    }

    private func sampleFleetState() throws -> FleetState {
        let json = Data(#"""
        {
          "mode": "propose",
          "enabled": true,
          "running": true,
          "lastTickAt": "2026-12-08T10:00:00.000Z",
          "snapshot": {
            "at": "2026-12-08T10:00:00.000Z",
            "threads": [
              {
                "key": "paseo:srv.resilience",
                "title": "iOS reconnect resilience",
                "project": "openagi",
                "state": "running",
                "lastActivityAt": "2026-12-08T09:59:00.000Z"
              }
            ],
            "sourceErrors": {}
          },
          "cards": [
            {
              "id": "card-resilience-1",
              "questionId": "q-resilience-1",
              "kind": "agent_decision",
              "headline": "Ship iOS reconnect resilience",
              "needsYou": true,
              "project": "openagi",
              "threadKey": "paseo:srv.resilience",
              "noticedAt": "2026-12-08T09:58:00.000Z"
            }
          ],
          "autonomy": {
            "handledToday": 7,
            "totalDecisions": 10,
            "autonomyPercent": 70,
            "recentActions": [
              {
                "id": "act-1",
                "slice": "ci",
                "summary": "Retried flaky test",
                "reverted": false,
                "at": "2026-12-08T09:55:00.000Z"
              }
            ]
          },
          "activeSummary": {
            "running": 2,
            "waitingCi": 1,
            "needsYou": 1,
            "total": 4
          }
        }
        """#.utf8)
        return try ProtocolDecoder.json.decode(FleetState.self, from: json)
    }

    private func sampleFleetHierarchy() throws -> FleetHierarchyResponse {
        let json = Data(#"""
        {
          "totalProjects": 1,
          "totalThemes": 1,
          "totalSessions": 2,
          "projects": [
            {
              "id": "openagi",
              "name": "openagi",
              "supervisorTitle": "OpenAGI Supervisor",
              "repo": "openagi/openagi",
              "pinned": true,
              "counts": { "running": 1, "idle": 1, "sleeping": 0, "total": 2 },
              "needsYouCount": 1,
              "themes": [
                {
                  "id": "mobile",
                  "name": "mobile",
                  "counts": { "running": 1, "idle": 1, "sleeping": 0, "total": 2 },
                  "needsYouCount": 1,
                  "sessions": [
                    {
                      "key": "paseo:srv.resilience",
                      "title": "iOS reconnect resilience",
                      "state": "running",
                      "theme": "mobile"
                    }
                  ]
                }
              ]
            }
          ]
        }
        """#.utf8)
        return try ProtocolDecoder.json.decode(FleetHierarchyResponse.self, from: json)
    }

    // MARK: - 1. WorkspaceCache Fleet Persistence & Backwards Compatibility

    func testWorkspaceCacheRoundTripsFleetStateAndHierarchy() throws {
        let fleetState = try sampleFleetState()
        let fleetHierarchy = try sampleFleetHierarchy()
        let fetchedAt = Date(timeIntervalSince1970: 1_800_000_123.5)

        let cache = WorkspaceCache(credentials: credentials, directory: directory)
        let original = WorkspaceSnapshot(
            fleetState: fleetState,
            fleetHierarchy: fleetHierarchy,
            fleetFetchedAt: fetchedAt
        )
        try cache.save(original)

        let loaded = cache.load()
        XCTAssertEqual(loaded, original)
        XCTAssertEqual(loaded.fleetState?.cards.first?.id, "card-resilience-1")
        XCTAssertEqual(loaded.fleetState?.autonomy?.handledCount, 7)
        XCTAssertEqual(loaded.fleetState?.autonomy?.autonomousPercent, 70)
        XCTAssertEqual(loaded.fleetState?.autonomy?.recentActions.first?.id, "act-1")
        XCTAssertEqual(loaded.fleetHierarchy?.projects.first?.name, "openagi")
        XCTAssertEqual(loaded.fleetHierarchy?.totalSessions, 2)
        XCTAssertEqual(loaded.fleetFetchedAt, fetchedAt)
    }

    func testWorkspaceCacheDecodesLegacyJSONWithoutFleetFields() throws {
        let legacyJSON = Data(#"""
        {
          "tasks": {},
          "tasksFetchedAt": {},
          "pendingActions": [],
          "clarifications": []
        }
        """#.utf8)

        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: legacyJSON)
        XCTAssertTrue(decoded.tasks.isEmpty)
        XCTAssertEqual(decoded.pendingActions, [])
        XCTAssertEqual(decoded.clarifications, [])
        XCTAssertNil(decoded.fleetState)
        XCTAssertNil(decoded.fleetHierarchy)
        XCTAssertNil(decoded.fleetFetchedAt)
    }

    @MainActor
    func testAppModelHydratesFleetFromDiskAndPersistsRefreshes() async throws {
        let cachedState = try sampleFleetState()
        let cachedHierarchy = try sampleFleetHierarchy()
        let cache = WorkspaceCache(credentials: credentials, directory: directory)
        try cache.save(WorkspaceSnapshot(
            fleetState: cachedState,
            fleetHierarchy: cachedHierarchy,
            fleetFetchedAt: Date().addingTimeInterval(-120)
        ))

        let hydrated = AppModel(
            credentials: credentials,
            client: makeClient(),
            store: SnapshotStore(directory: directory),
            queue: OutboundQueue(directory: directory),
            chatDirectory: directory
        )
        XCTAssertEqual(hydrated.latestFleetState, cachedState, "Launch must hydrate FleetState synchronously from cache")
        XCTAssertEqual(hydrated.latestFleetHierarchy, cachedHierarchy, "Launch must hydrate FleetHierarchy synchronously from cache")
        XCTAssertEqual(hydrated.fleetNeedsYouCount, 1)

        // Offline refresh must preserve cached fleet state instead of blanking it.
        ResilienceStubProtocol.handler = { _ in .failure(URLError(.notConnectedToInternet)) }
        await hydrated.refreshFleet(force: true)
        XCTAssertEqual(hydrated.latestFleetState, cachedState)
        XCTAssertEqual(hydrated.latestFleetHierarchy, cachedHierarchy)

        // Fresh network response updates both in-memory model and disk cache.
        let freshStateJSON = Data(#"""
        {
          "mode": "autonomous",
          "enabled": true,
          "running": true,
          "snapshot": { "threads": [], "sourceErrors": {} },
          "cards": [],
          "activeSummary": { "running": 5, "waitingCi": 0, "needsYou": 0, "total": 5 }
        }
        """#.utf8)
        let freshHierarchyJSON = Data(#"""
        {
          "totalProjects": 1,
          "totalThemes": 0,
          "totalSessions": 5,
          "projects": [
            {
              "id": "web",
              "name": "web",
              "counts": { "running": 5, "idle": 0, "sleeping": 0, "total": 5 },
              "needsYouCount": 0,
              "themes": []
            }
          ]
        }
        """#.utf8)
        ResilienceStubProtocol.handler = { request in
            let body = request.url?.path == "/fleet/api/hierarchy" ? freshHierarchyJSON : freshStateJSON
            return .success((HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, body))
        }

        await hydrated.refreshFleet(force: true)
        XCTAssertEqual(hydrated.latestFleetState?.mode, "autonomous")
        XCTAssertEqual(hydrated.latestFleetHierarchy?.projects.first?.name, "web")
        XCTAssertNotNil(hydrated.workspace.fleetFetchedAt)

        // Reloading a brand new AppModel from the same cache directory picks up the persisted refresh.
        let relaunched = AppModel(
            credentials: credentials,
            client: makeClient(),
            store: SnapshotStore(directory: directory),
            queue: OutboundQueue(directory: directory),
            chatDirectory: directory
        )
        XCTAssertEqual(relaunched.latestFleetState?.mode, "autonomous")
        XCTAssertEqual(relaunched.latestFleetHierarchy?.projects.first?.name, "web")
    }

    // MARK: - 2. EventStreamController Grace Period, Fast Silent Retry & Instant Wakeup

    @MainActor
    func testEventStreamTransientDropSuppressedWithinGraceWindow() async throws {
        let attempts = OSAllocatedUnfairLock(initialState: 0)
        ResilienceStubProtocol.handler = { request in
            let n = attempts.withLock { $0 += 1; return $0 }
            let body = n == 1
                ? "event: hello\ndata: {}\n\n"
                : "event: task-updated\ndata: {\"op\":\"update\"}\n\n"
            return .success((
                HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                Data(body.utf8)
            ))
        }

        let controller = EventStreamController(
            client: makeClient(),
            monitorNetwork: false,
            disconnectGraceNanoseconds: 600_000_000,
            fastRetryNanoseconds: 30_000_000,
            baseBackoffNanoseconds: 200_000_000,
            jitterEnabled: false
        )

        var iterator = controller.events().makeAsyncIterator()
        let first = await iterator.next()
        XCTAssertEqual(first, .hello)
        XCTAssertTrue(controller.isConnected)
        XCTAssertEqual(controller.reconnectCount, 0)
        XCTAssertNotNil(controller.lastConnectedAt)

        // Track whether `isConnected` ever flips to `false` during the fast silent reconnect.
        let sawDisconnect = OSAllocatedUnfairLock(initialState: false)
        withObservationTracking {
            _ = controller.isConnected
        } onChange: {
            sawDisconnect.withLock { $0 = true }
        }

        let second = await iterator.next()
        XCTAssertEqual(second, .taskUpdated)
        XCTAssertTrue(controller.isConnected)
        XCTAssertFalse(sawDisconnect.withLock { $0 }, "Brief transient drop + fast silent reconnect must not flicker isConnected")
        XCTAssertGreaterThanOrEqual(controller.reconnectCount, 1)

        controller.stop()
        XCTAssertFalse(controller.isConnected)
    }

    @MainActor
    func testEventStreamSustainedDropFlipsDisconnectedAfterGraceWindow() async throws {
        let attempts = OSAllocatedUnfairLock(initialState: 0)
        ResilienceStubProtocol.handler = { request in
            let n = attempts.withLock { $0 += 1; return $0 }
            if n == 1 {
                return .success((
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                    Data("event: hello\ndata: {}\n\n".utf8)
                ))
            }
            return .failure(URLError(.networkConnectionLost))
        }

        let controller = EventStreamController(
            client: makeClient(),
            monitorNetwork: false,
            disconnectGraceNanoseconds: 120_000_000,
            fastRetryNanoseconds: 40_000_000,
            baseBackoffNanoseconds: 400_000_000,
            jitterEnabled: false
        )

        var iterator = controller.events().makeAsyncIterator()
        let first = await iterator.next()
        XCTAssertEqual(first, .hello)
        XCTAssertTrue(controller.isConnected)

        // Wait past the 120ms grace window while retries continue failing.
        try await Task.sleep(nanoseconds: 250_000_000)
        XCTAssertFalse(controller.isConnected, "Sustained drop past the grace window must flip isConnected to false")

        controller.stop()
    }

    @MainActor
    func testEventStreamReconnectNowWakesUpBackoffImmediately() async throws {
        let attempts = OSAllocatedUnfairLock(initialState: 0)
        let shouldSucceed = OSAllocatedUnfairLock(initialState: false)
        ResilienceStubProtocol.handler = { request in
            _ = attempts.withLock { $0 += 1; return $0 }
            if shouldSucceed.withLock({ $0 }) {
                return .success((
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                    Data("event: hello\ndata: {}\n\n".utf8)
                ))
            }
            return .failure(URLError(.notConnectedToInternet))
        }

        // Long 10s base backoff so without `reconnectNow()` the test would time out.
        let controller = EventStreamController(
            client: makeClient(),
            monitorNetwork: false,
            disconnectGraceNanoseconds: 100_000_000,
            fastRetryNanoseconds: 20_000_000,
            baseBackoffNanoseconds: 10_000_000_000,
            maxBackoffNanoseconds: 15_000_000_000,
            jitterEnabled: false
        )

        let stream = controller.events()
        let receivedHello = expectation(description: "received hello after reconnectNow")
        let reader = Task {
            for await event in stream {
                if event == .hello {
                    receivedHello.fulfill()
                    break
                }
            }
        }

        // Let the initial attempt fail and enter the 10s backoff sleep.
        try await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertFalse(controller.isConnected)
        XCTAssertGreaterThanOrEqual(attempts.withLock { $0 }, 1)

        let start = Date()
        shouldSucceed.withLock { $0 = true }
        controller.reconnectNow()

        await fulfillment(of: [receivedHello], timeout: 1.5)
        let elapsed = Date().timeIntervalSince(start)
        XCTAssertLessThan(elapsed, 1.5, "reconnectNow() must cancel sleeping backoff immediately")
        XCTAssertTrue(controller.isConnected)

        reader.cancel()
        controller.stop()
    }

    // MARK: - 3. DaemonClient SSE Watchdog & Transient GET Retry

    func testShouldRetryTransientGETClassifiesErrorsCorrectly() {
        // Retryable transport errors (both raw URLError and DaemonError.transport)
        let retryableCodes: [URLError.Code] = [
            .networkConnectionLost,
            .timedOut,
            .cannotConnectToHost,
            .notConnectedToInternet,
            .dnsLookupFailed
        ]
        for code in retryableCodes {
            XCTAssertTrue(DaemonClient.shouldRetryTransientGET(URLError(code)), "Expected retry for \(code)")
            XCTAssertTrue(DaemonClient.shouldRetryTransientGET(DaemonError.transport(URLError(code))), "Expected retry for wrapped \(code)")
        }

        // Non-retryable HTTP / protocol / cancellation errors
        XCTAssertFalse(DaemonClient.shouldRetryTransientGET(DaemonError.unauthorized))
        XCTAssertFalse(DaemonClient.shouldRetryTransientGET(DaemonError.notFound))
        XCTAssertFalse(DaemonClient.shouldRetryTransientGET(DaemonError.conflict))
        XCTAssertFalse(DaemonClient.shouldRetryTransientGET(DaemonError.server(500)))
        XCTAssertFalse(DaemonClient.shouldRetryTransientGET(DaemonError.server(503)))
        XCTAssertFalse(DaemonClient.shouldRetryTransientGET(DaemonError.malformedResponse))
        XCTAssertFalse(DaemonClient.shouldRetryTransientGET(DaemonError.transport(URLError(.cancelled))))
        XCTAssertFalse(DaemonClient.shouldRetryTransientGET(CancellationError()))
    }

    func testSSESessionConfigurationUsesHalfOpenSocketWatchdog() async throws {
        let config = DaemonClient.makeSSESessionConfiguration()
        XCTAssertEqual(config.timeoutIntervalForRequest, 60)
        XCTAssertEqual(config.timeoutIntervalForResource, 86_400)

        ResilienceStubProtocol.handler = { request in
            .success((
                HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                Data("event: hello\ndata: {}\n\n".utf8)
            ))
        }
        let stream = try await makeClient().eventStream()
        for try await _ in stream {}
        XCTAssertEqual(ResilienceStubProtocol.lastRequest?.timeoutInterval, 60)
    }

    func testIdempotentGETRetriesOnceAfterTransientDropAndDoesNotRetryHTTP500() async throws {
        let attempts = OSAllocatedUnfairLock(initialState: 0)
        ResilienceStubProtocol.handler = { request in
            let n = attempts.withLock { $0 += 1; return $0 }
            if n == 1 {
                return .failure(URLError(.networkConnectionLost))
            }
            return .success((
                HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                Data(#"{"mode":"propose","enabled":true,"running":true}"#.utf8)
            ))
        }

        let state = try await makeClient().fleetState()
        XCTAssertEqual(state.mode, "propose")
        XCTAssertEqual(attempts.withLock { $0 }, 2, "Transient URLError on GET must succeed on automatic 1-time retry")

        // Server 500 must NOT retry.
        attempts.withLock { $0 = 0 }
        ResilienceStubProtocol.handler = { request in
            attempts.withLock { $0 += 1 }
            return .success((
                HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!,
                Data("{}".utf8)
            ))
        }
        do {
            _ = try await makeClient().fleetState()
            XCTFail("Expected server(500) error")
        } catch let error as DaemonError {
            XCTAssertEqual(error, .server(500))
        }
        XCTAssertEqual(attempts.withLock { $0 }, 1, "HTTP 500 must never be retried")
    }
}
