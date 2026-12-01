import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

// The iPhone side of Watch and notification actions: what a live card looks
// like on the Watch (exact choices, no admin bypass, no "open the chat", no
// approve-all), and SupervisorActionCenter sending through the one card route
// with the action's key and the decision the owner saw, telling the truth
// about stale decisions and offline sends. Against StubProtocol
// (DaemonClientTests.swift); synthetic fixtures.
final class WatchLinkTests: XCTestCase {
    private nonisolated(unsafe) static var requests: [URLRequest] = []

    override func setUp() {
        Self.requests = []
        StubProtocol.failure = nil
    }

    override func tearDown() {
        StubProtocol.failure = nil
    }

    private func client() -> DaemonClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        return DaemonClient(server: URL(string: "http://mac.tail1234.ts.net:43210")!, nodeID: "mobile:watch-link",
                            token: String(repeating: "w", count: 43), session: URLSession(configuration: config))
    }

    private func stub(status: Int, body: String) {
        StubProtocol.handler = { request in
            Self.requests.append(request)
            return (HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
    }

    private static func json(_ request: URLRequest) -> [String: Any] {
        let data = request.httpBodyStream.map { stream -> Data in
            stream.open(); defer { stream.close() }
            var data = Data(); var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            return data
        } ?? request.httpBody ?? Data()
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    @MainActor
    private func center() -> SupervisorActionCenter {
        let defaults = UserDefaults(suiteName: "watch-link-\(UUID().uuidString)")!
        let center = SupervisorActionCenter(defaults: defaults)
        let client = client()
        center.clientFactory = { client }
        return center
    }

    @MainActor
    private func settle(_ center: SupervisorActionCenter, _ id: String) async throws -> SupervisorActionState {
        for _ in 0..<200 {
            if let state = center.state(of: id), state.isFinal || { if case .failed = state { return true } else { return false } }() {
                return state
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTFail("no answer for \(id)")
        return .queued
    }

    @MainActor
    private var mergeCard: SupervisorCard {
        var card = SupervisorCard(id: "fq_merge", kind: "merge_ready", headline: "Merge PR #12?",
                                  primaryAction: SupervisorCardAction(op: "merge", label: "Merge", value: "merge"),
                                  secondaryAction: SupervisorCardAction(op: "defer", label: "Later", value: "later"),
                                  extraActions: [SupervisorCardAction(op: "admin_merge", label: "Admin merge"),
                                                 SupervisorCardAction(op: "open_chat", label: "Open chat")])
        card.revision = "0123456789abcdef"
        card.prRef = "fixture/repo#12"
        card.headSha = "abc1234def"
        return card
    }

    @MainActor
    func testAWatchCardHasOnlyTheExactChoicesAndCarriesTheRevision() {
        let watch = SupervisorWatchCards.card(mergeCard)
        XCTAssertEqual(watch.choices.map(\.label), ["Merge", "Later"], "no admin bypass, no open-the-chat on the Watch")
        XCTAssertEqual(watch.revision, "0123456789abcdef")
        XCTAssertEqual(watch.headSha, "abc1234def")
        XCTAssertTrue(watch.items.isEmpty)
    }

    func testAnswersDifferingOnlyInCaseBothReachTheWatch() {
        let card = SupervisorCard(id: "fq_branch", kind: "decision", headline: "Which branch?",
                                  primaryAction: SupervisorCardAction(op: "answer", label: "delete Feature", value: "delete Feature"),
                                  secondaryAction: SupervisorCardAction(op: "answer", label: "delete feature", value: "delete feature"),
                                  extraActions: [])
        let watch = SupervisorWatchCards.card(card)
        XCTAssertTrue(watch.choices.contains { $0.value == "delete Feature" })
        XCTAssertTrue(watch.choices.contains { $0.value == "delete feature" })
    }

    @MainActor
    func testACardActionGoesOutOnceWithItsKeyAndExpectedDecision() async throws {
        stub(status: 200, body: #"{"result":{"ok":true,"kind":"answer","status":"sent","delivery":{"status":"sent"}}}"#)
        let center = center()
        let action = SupervisorWatchCards.card(mergeCard).action(for: .init(label: "Merge", op: "merge", value: "merge"), origin: .watch)
        XCTAssertTrue(center.submit(action))
        XCTAssertFalse(center.submit(action), "the same action twice is one")
        let state = try await settle(center, action.id)
        XCTAssertTrue(state.hubHasIt)
        let acts = Self.requests.filter { $0.url?.path == "/fleet/api/cards/fq_merge/act" }
        XCTAssertEqual(acts.count, 1)
        let body = Self.json(acts[0])
        XCTAssertEqual(body["idempotencyKey"] as? String, action.id)
        XCTAssertEqual((body["expected"] as? [String: Any])?["revision"] as? String, "0123456789abcdef")
        XCTAssertEqual((body["expected"] as? [String: Any])?["headSha"] as? String, "abc1234def")
    }

    @MainActor
    func testAStaleDecisionIsReportedAsNotSent() async throws {
        stub(status: 409, body: #"{"error":"This decision changed since it was shown. Nothing was sent; review the current one.","code":"stale","reason":"superseded","sent":false}"#)
        let center = center()
        let action = SupervisorWatchCards.card(mergeCard).action(for: .init(label: "Merge", op: "merge", value: "merge"), origin: .watch)
        center.submit(action)
        let state = try await settle(center, action.id)
        XCTAssertEqual(state, .notSent(reason: "superseded", detail: "This decision changed since it was shown. Nothing was sent; review the current one."))
    }

    @MainActor
    func testOfflineStaysQueuedAndRetriesWithTheSameKey() async throws {
        StubProtocol.failure = URLError(.notConnectedToInternet)
        StubProtocol.handler = { request in
            Self.requests.append(request)
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data())
        }
        let center = center()
        let action = SupervisorWatchCards.card(mergeCard).action(for: .init(label: "Later", op: "defer", value: "later"), origin: .phone)
        center.submit(action)
        let offline = try await settle(center, action.id)
        XCTAssertEqual(offline, .failed("offline", retryable: true))
        XCTAssertFalse(offline.hubHasIt, "never shown as sent")
        StubProtocol.failure = nil
        stub(status: 200, body: #"{"result":{"ok":true,"delivery":{"status":"queued","permissionRequired":true}},"duplicate":false}"#)
        center.drain()
        var held = SupervisorActionState.queued
        for _ in 0..<200 {
            if let s = center.state(of: action.id), case .held = s { held = s; break }
            try await Task.sleep(for: .milliseconds(20))
        }
        if case .held = held {} else { XCTFail("a permission-held delivery shows as held, not failed: \(held)") }
        let keys = Self.requests.filter { $0.url?.path == "/fleet/api/cards/fq_merge/act" }.map { Self.json($0)["idempotencyKey"] as? String }
        XCTAssertEqual(Set(keys.compactMap { $0 }), [action.id], "every try carries the original key")
    }

    @MainActor
    func testAWatchMessageGoesToTheSupervisorConversationQueueWithItsIdAsTheTurnId() async throws {
        stub(status: 202, body: #"{"requestId":"watch-act-0f1e2d3c","duplicate":false,"queue":{"revision":1,"items":[]}}"#)
        let center = center()
        let action = SupervisorDeviceAction(id: "watch-act-0f1e2d3c", kind: .chat(text: "What does that unblock?"),
                                            target: SupervisorActionTarget(headline: "Supervisor chat"), label: "Send", origin: .watch)
        center.submit(action)
        let state = try await settle(center, action.id)
        XCTAssertTrue(state.hubHasIt)
        let queued = try XCTUnwrap(Self.requests.first { $0.url?.path == "/conversations/supervisor/queue" })
        let body = Self.json(queued)
        XCTAssertEqual(body["text"] as? String, "What does that unblock?")
        XCTAssertEqual(body["requestId"] as? String, "watch-act-0f1e2d3c")
        XCTAssertEqual(SupervisorActionCenter.turnID("watch-act-a.b:c"), "watch-act-a-b-c")
    }

    @MainActor
    func testTryAgainAfterTheHubRefusedTheMessageSendsItAsANewOne() async throws {
        final class Seen: @unchecked Sendable { var ids: [String] = [] }
        let seen = Seen()
        StubProtocol.failure = nil
        StubProtocol.handler = { request in
            Self.requests.append(request)
            let id = Self.json(request)["requestId"] as? String ?? ""
            seen.ids.append(id)
            // The hub refused the first id (it ran nothing) and keeps that
            // answer for it.
            if id == "watch-act-5e6f7a8b" {
                return (HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!,
                        Data(#"{"error":"queue_full","message":"The queue is full."}"#.utf8))
            }
            let body = #"{"requestId":"\#(id)","duplicate":false,"queue":{"revision":2,"items":[]}}"#
            return (HTTPURLResponse(url: request.url!, statusCode: 202, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
        let center = center()
        let action = SupervisorDeviceAction(id: "watch-act-5e6f7a8b", kind: .chat(text: "Synthetic: is the docs build green?"),
                                            target: SupervisorActionTarget(headline: "Supervisor chat"), label: "Send", origin: .watch)
        center.submit(action)
        let ended = try await settle(center, action.id)
        guard case .failed(_, false) = ended else { return XCTFail("refused: not retried on its own: \(ended)") }
        center.retry(action.id)
        var state = ended
        for _ in 0..<200 {
            if let s = center.state(of: action.id), s.hubHasIt { state = s; break }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertTrue(state.hubHasIt, "sent as a new message: \(state)")
        XCTAssertEqual(seen.ids, ["watch-act-5e6f7a8b", "watch-act-5e6f7a8b-r1"], "a new turn id, not the refused one again")
        XCTAssertEqual(SupervisorActionCenter.turnID(String(repeating: "a", count: 140), round: 2).count, 128)
        XCTAssertTrue(SupervisorActionCenter.turnID(String(repeating: "a", count: 140), round: 2).hasSuffix("-r2"))
    }

    @MainActor
    func testNothingGoesOutThroughAPairingTheOwnerDisconnected() async throws {
        stub(status: 200, body: #"{"result":{"ok":true,"delivery":{"status":"sent"}}}"#)
        let center = SupervisorActionCenter(defaults: UserDefaults(suiteName: "watch-link-release-\(UUID().uuidString)")!)
        center.fallbackFactory = { nil }   // Disconnect cleared the stored pairing too.
        let client = client()
        center.use(client)
        XCTAssertEqual(center.clientFactory()?.pairingID, client.pairingID)
        center.release(client)
        XCTAssertNil(center.clientFactory(), "the disconnected client is let go")
        var action = SupervisorWatchCards.card(mergeCard).action(for: .init(label: "Merge", op: "merge", value: "merge"), origin: .watch)
        action.pairing = client.pairingID
        center.submit(action, fromWatch: true)
        center.drain()
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(Self.requests.filter { $0.url?.path == "/fleet/api/cards/fq_merge/act" }.isEmpty,
                      "never sent through the pairing the owner disconnected")
    }

    @MainActor
    func testAQueueAlreadySendingStopsWhenTheOwnerDisconnects() async throws {
        StubProtocol.failure = nil
        StubProtocol.handler = { request in
            Self.requests.append(request)
            // Each card action takes a moment to answer.
            if request.url?.path.hasSuffix("/act") == true { Thread.sleep(forTimeInterval: 0.3) }
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                    Data(#"{"result":{"ok":true,"delivery":{"status":"sent"}}}"#.utf8))
        }
        let center = SupervisorActionCenter(defaults: UserDefaults(suiteName: "watch-link-midqueue-\(UUID().uuidString)")!)
        center.fallbackFactory = { nil }
        let client = client()
        center.use(client)
        for _ in 0..<2 {
            var action = SupervisorWatchCards.card(mergeCard).action(for: .init(label: "Merge", op: "merge", value: "merge"), origin: .watch)
            action.pairing = client.pairingID
            center.submit(action, fromWatch: true)
        }
        // The owner disconnects while the first is in flight.
        try await Task.sleep(for: .milliseconds(100))
        center.release(client)
        try await Task.sleep(for: .milliseconds(900))
        XCTAssertEqual(Self.requests.filter { $0.url?.path == "/fleet/api/cards/fq_merge/act" }.count, 1,
                       "the one already sent finishes; the next is never sent to the disconnected hub")
    }

    @MainActor
    func testAQueueReplyThatDoesNotNameTheMessageIsNotSettledAsSent() async throws {
        stub(status: 202, body: "{}")
        let center = center()
        let action = SupervisorDeviceAction(id: "watch-act-1a2b3c4d", kind: .chat(text: "Synthetic: is the docs build green?"),
                                            target: SupervisorActionTarget(headline: "Supervisor chat"), label: "Send", origin: .watch)
        center.submit(action)
        let state = try await settle(center, action.id)
        XCTAssertFalse(state.hubHasIt, "an empty acknowledgment proves nothing")
        if case .failed(_, true) = state {} else { XCTFail("retried under the same turn id: \(state)") }
    }

    @MainActor
    func testAQueuedActionNeverGoesThroughAnotherPairing() async throws {
        StubProtocol.failure = URLError(.notConnectedToInternet)
        StubProtocol.handler = { request in
            Self.requests.append(request)
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data())
        }
        let center = center()
        let action = SupervisorDeviceAction(kind: .chat(text: "Synthetic: pause the docs deploy"),
                                            target: SupervisorActionTarget(headline: "Supervisor chat"),
                                            label: "Send", origin: .watch)
        center.submit(action)
        _ = try await settle(center, action.id)
        // The owner pairs this iPhone with another OpenAGI.
        StubProtocol.failure = nil
        stub(status: 200, body: #"{"ok":true}"#)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        let other = DaemonClient(server: URL(string: "http://other-host.tail1234.ts.net:43210")!, nodeID: "mobile:other",
                                 token: String(repeating: "o", count: 43), session: URLSession(configuration: config))
        center.clientFactory = { other }
        let before = Self.requests.count
        center.drain()
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(Self.requests.dropFirst(before).allSatisfy { $0.url?.host != "other-host.tail1234.ts.net" },
                      "a message confirmed for one OpenAGI is never sent to another")
        if case .failed(_, true) = center.state(of: action.id) {} else { XCTFail("it waits: \(String(describing: center.state(of: action.id)))") }
    }

    @MainActor
    func testAWatchActionIsOnlySentThroughThePairingTheWatchWasShown() async throws {
        stub(status: 200, body: #"{"result":{"ok":true,"kind":"answer","status":"sent","delivery":{"status":"sent"}}}"#)
        let center = center()
        // Confirmed on the Watch for another OpenAGI (the phone switched since).
        var elsewhere = SupervisorWatchCards.card(mergeCard).action(for: .init(label: "Later", op: "defer", value: "later"), origin: .watch)
        elsewhere.pairing = "http://other-host.tail1234.ts.net:43210#mobile:other"
        center.submit(elsewhere, fromWatch: true)
        // Confirmed before the Watch was shown any OpenAGI.
        let unknown = SupervisorWatchCards.card(mergeCard).action(for: .init(label: "Later", op: "defer", value: "later"), origin: .watch)
        center.submit(unknown, fromWatch: true)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(Self.requests.filter { $0.url?.path == "/fleet/api/cards/fq_merge/act" }.isEmpty, "neither goes through this pairing")
        if case .failed(_, true) = center.state(of: elsewhere.id) {} else { XCTFail("waits for its own pairing: \(String(describing: center.state(of: elsewhere.id)))") }
        if case .failed(_, false) = center.state(of: unknown.id) {} else { XCTFail("parked until the owner retries: \(String(describing: center.state(of: unknown.id)))") }
        // The same pairing as now: sent.
        var here = SupervisorWatchCards.card(mergeCard).action(for: .init(label: "Merge", op: "merge", value: "merge"), origin: .watch)
        here.pairing = client().pairingID
        center.submit(here, fromWatch: true)
        let state = try await settle(center, here.id)
        XCTAssertTrue(state.hubHasIt, "\(state)")
    }

    @MainActor
    func testAnInterruptedSendResumesAfterRelaunch() async throws {
        let suite = "watch-link-relaunch-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        var outbox = SupervisorActionOutbox()
        let action = SupervisorWatchCards.card(mergeCard).action(for: .init(label: "Merge", op: "merge", value: "merge"), origin: .watch)
        // Confirmed for a pairing whose OpenAGI keeps one card action per key:
        // resending after a relaunch cannot run it twice.
        outbox.enqueue(action, pairing: self.client().pairingID)
        outbox.markSending(action.id)
        // And one on an OpenAGI not known to: it may have gone through, so
        // it is unconfirmed and never resent on its own.
        let unguarded = SupervisorWatchCards.card(mergeCard).action(for: .init(label: "Merge", op: "merge", value: "merge"), origin: .watch)
        outbox.enqueue(unguarded, pairing: "http://older-host.tail1234.ts.net:43210#mobile:old")
        outbox.markSending(unguarded.id)
        defaults.set(outbox.encoded(), forKey: "supervisor.actionOutbox.v1")
        defaults.set([self.client().pairingID: true], forKey: "supervisor.cardActGuards")
        stub(status: 200, body: #"{"result":{"ok":true,"delivery":{"status":"sent"}},"duplicate":true}"#)
        let relaunched = SupervisorActionCenter(defaults: defaults)
        let client = client()
        relaunched.clientFactory = { client }
        relaunched.drain()
        // Restored as "interrupted, will retry"; wait for the resend's answer.
        var state = SupervisorActionState.queued
        for _ in 0..<200 {
            if let s = relaunched.state(of: action.id), s.hubHasIt || s.isFinal { state = s; break }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertTrue(state.hubHasIt, "resent with the same key; the hub answers with the first outcome")
        let acts = Self.requests.filter { $0.url?.path == "/fleet/api/cards/fq_merge/act" }
        XCTAssertEqual(acts.compactMap { Self.json($0)["idempotencyKey"] as? String }, [action.id], "only the replay-safe one went again")
        guard case .unconfirmed = relaunched.state(of: unguarded.id) else {
            return XCTFail("may have run: unconfirmed, not resent: \(String(describing: relaunched.state(of: unguarded.id)))")
        }
    }
}
