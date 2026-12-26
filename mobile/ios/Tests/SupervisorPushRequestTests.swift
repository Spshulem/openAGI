import UIKit
import UserNotifications
import XCTest
import os
@testable import OpenAGI

// The HTTP side of push: what a button tap sends to the daemon, how its
// result is judged, and the two registration calls (relay, then daemon).
// Uses DaemonClientTests' StubProtocol, so nothing leaves the process.
final class SupervisorPushRequestTests: XCTestCase {
    func testPushEnvironmentComesFromTheSigningProfile() {
        func profile(_ aps: String?) -> Data {
            let entitlements = aps.map { "<key>aps-environment</key><string>\($0)</string>" } ?? ""
            let plist = #"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>"#
                + "<key>Entitlements</key><dict>\(entitlements)</dict></dict></plist>"
            // Wrapped like the CMS signature around a real profile.
            return Data([0x30, 0x82, 0x00, 0xff]) + Data(plist.utf8) + Data([0xa0, 0x00, 0x31])
        }
        XCTAssertEqual(PushRegistrar.environment(profile: profile("development")), "sandbox")
        XCTAssertEqual(PushRegistrar.environment(profile: profile("production")), "production")
        XCTAssertEqual(PushRegistrar.environment(profile: profile(nil)), "sandbox")
        XCTAssertEqual(PushRegistrar.environment(profile: Data("garbage".utf8)), "sandbox")
        // No profile: an App Store build (the simulator has no real tokens).
        XCTAssertEqual(PushRegistrar.environment(profile: nil), "sandbox", "tests run on the simulator")
    }

    override func tearDown() {
        StubProtocol.handler = nil
        StubProtocol.failure = nil
        StubProtocol.lastRequest = nil
        super.tearDown()
    }

    private var stubSession: URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        return URLSession(configuration: config)
    }

    private func makeClient() -> DaemonClient {
        DaemonClient(server: URL(string: "http://mac.tail1234.ts.net:43210")!, nodeID: "mobile:abc",
                     token: String(repeating: "a", count: 43), session: stubSession)
    }

    private func respond(_ status: Int, _ body: String) {
        StubProtocol.handler = { request in
            (HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
    }

    private func body(of request: URLRequest) throws -> [String: Any] {
        let stream = try XCTUnwrap(request.httpBodyStream)
        stream.open(); defer { stream.close() }
        var data = Data(); var buffer = [UInt8](repeating: 0, count: 1024)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    // MARK: - Answer action → request

    private func send(_ action: SupervisorAnswerAction) async -> SupervisorAnswerOutcome {
        let client = makeClient()
        do {
            switch action {
            case let .answer(id, answer):
                return .of(error: nil, delivery: try await client.fleetAnswer(questionID: id, answer: answer).delivery)
            case let .reply(id, text):
                return .of(error: nil, delivery: try await client.fleetReply(questionID: id, reply: text).delivery)
            case let .dismiss(id):
                _ = try await client.fleetDismiss(questionID: id)
                return .done
            case .open:
                return .done
            }
        } catch {
            return .of(error: error, delivery: nil)
        }
    }

    func testAnswerButtonPostsTheExactOption() async throws {
        respond(200, #"{"delivery":{"status":"sent"}}"#)
        let action = try XCTUnwrap(SupervisorAnswerAction.from(
            actionIdentifier: "answer.1", defaultActionIdentifier: "default",
            userInfo: ["questionId": "fq123", "options": ["Approve", " Skip "]]))
        let outcome = await send(action)
        XCTAssertEqual(outcome, .done)
        let request = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/fleet/api/questions/fq123")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-OpenAGI-Node-ID"), "mobile:abc")
        XCTAssertEqual(try body(of: request) as? [String: String], ["answer": " Skip "])
    }

    func testReplyFieldPostsTheTypedTextAsTheQuestionsReply() async throws {
        respond(200, #"{"delivery":{"status":"sent"}}"#)
        let action = try XCTUnwrap(SupervisorAnswerAction.from(
            actionIdentifier: "reply", defaultActionIdentifier: "default",
            userInfo: ["questionId": "fq123", "options": ["Approve"]], userText: "  use the staging DB  "))
        XCTAssertEqual(action, .reply(questionId: "fq123", text: "use the staging DB"))
        let outcome = await send(action)
        XCTAssertEqual(outcome, .done)
        let request = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/fleet/api/questions/fq123")
        XCTAssertEqual(try body(of: request) as? [String: String], ["reply": "use the staging DB"])
    }

    func testDismissButtonPostsDismissTrue() async throws {
        respond(200, "{}")
        let outcome = await send(.dismiss(questionId: "fq123"))
        XCTAssertEqual(outcome, .done)
        let request = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(request.url?.path, "/fleet/api/questions/fq123")
        XCTAssertEqual(try body(of: request) as? [String: Bool], ["dismiss": true])
    }

    func testAlreadyClosedQuestionCountsAsDone() async {
        respond(404, #"{"error":"not-found"}"#)
        let notFound = await send(.answer(questionId: "gone", answer: "Approve"))
        XCTAssertEqual(notFound, .done)
        respond(409, #"{"error":"closed"}"#)
        let conflict = await send(.dismiss(questionId: "gone"))
        XCTAssertEqual(conflict, .done)
    }

    func testFailuresAndUndeliveredAnswersAreNotSent() async {
        respond(500, "{}")
        let serverError = await send(.answer(questionId: "q", answer: "Approve"))
        XCTAssertEqual(serverError, .failed)
        respond(401, "{}")
        let unauthorized = await send(.answer(questionId: "q", answer: "Approve"))
        XCTAssertEqual(unauthorized, .failed)
        StubProtocol.failure = URLError(.notConnectedToInternet)
        let offline = await send(.answer(questionId: "q", answer: "Approve"))
        XCTAssertEqual(offline, .failed)
        StubProtocol.failure = URLError(.timedOut)
        let timedOut = await send(.answer(questionId: "q", answer: "Approve"))
        XCTAssertEqual(timedOut, .unknown)
        StubProtocol.failure = URLError(.cancelled)
        let cancelled = await send(.answer(questionId: "q", answer: "Approve"))
        XCTAssertEqual(cancelled, .unknown)
        StubProtocol.failure = nil

        respond(200, #"{"delivery":{"status":"blocked","detail":"Agent is busy"}}"#)
        let blocked = await send(.answer(questionId: "q", answer: "Approve"))
        XCTAssertEqual(blocked, .undelivered("Agent is busy"))
        respond(200, #"{"delivery":{"status":"queued","detail":"Saved."}}"#)
        let queued = await send(.answer(questionId: "q", answer: "Approve"))
        XCTAssertEqual(queued, .done, "queued answers are durably accepted")
        respond(200, #"{"delivery":{"status":"failed"}}"#)
        let failed = await send(.answer(questionId: "q", answer: "Approve"))
        XCTAssertEqual(failed, .undelivered("The agent could not be reached"))
        respond(200, #"{"delivery":{"status":"dry-run"}}"#)
        let dryRun = await send(.answer(questionId: "q", answer: "Approve"))
        XCTAssertEqual(dryRun, .done)
    }

    func testStaleAlertsAreOnlyThoseForClosedQuestions() {
        let stale = SupervisorAnswerSender.staleNotificationIDs(
            delivered: [(id: "n1", questionID: "open"), (id: "n2", questionID: "closed"), (id: "n3", questionID: nil),
                        (id: "n4", questionID: "outcome:aw_done")],
            open: ["open"])
        XCTAssertEqual(stale, ["n2"], "an outcome alert is not a closed question")
    }

    // MARK: - Registration

    func testRelayRegisterSendsTokensAndReturnsPass() async throws {
        respond(200, #"{"pass":"p1.abc.def"}"#)
        let relay = PushRelayClient(base: URL(string: "https://push.example.com")!, session: stubSession)
        let pass = try await relay.register(deviceToken: "aa01", startToken: "bb02", env: "sandbox")
        XCTAssertEqual(pass, "p1.abc.def")
        let request = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "https://push.example.com/v1/register")
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"), "the relay never sees the node token")
        XCTAssertEqual(try body(of: request) as? [String: String],
                       ["deviceToken": "aa01", "startToken": "bb02", "env": "sandbox"])
    }

    func testRelayRegisterWithoutStartTokenOmitsIt() async throws {
        respond(200, #"{"pass":"p1.alerts.only"}"#)
        let relay = PushRelayClient(base: URL(string: "https://push.example.com")!, session: stubSession)
        let pass = try await relay.register(deviceToken: "aa01", startToken: nil, env: "production")
        XCTAssertEqual(pass, "p1.alerts.only")
        XCTAssertEqual(try body(of: XCTUnwrap(StubProtocol.lastRequest)) as? [String: String],
                       ["deviceToken": "aa01", "env": "production"])
    }

    func testRelayUnregisterSendsThePass() async throws {
        respond(200, #"{"ok":true}"#)
        let relay = PushRelayClient(base: URL(string: "https://push.example.com")!, session: stubSession)
        try await relay.unregister(pass: "p1.old.pass")
        let request = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "https://push.example.com/v1/unregister")
        XCTAssertEqual(try body(of: request) as? [String: String], ["pass": "p1.old.pass"])
    }

    func testRelayErrorsAreTyped() async {
        let relay = PushRelayClient(base: URL(string: "https://push.example.com")!, session: stubSession)
        respond(429, #"{"error":"rate-limited"}"#)
        await assertRelayThrows(relay, .rejected("rate-limited"))
        respond(502, "oops")
        await assertRelayThrows(relay, .server(502))
        respond(200, #"{"pass":"not-a-pass"}"#)
        await assertRelayThrows(relay, .malformedResponse)
        StubProtocol.failure = URLError(.timedOut)
        await assertRelayThrows(relay, .transport)
    }

    func testRelayUnregisterAcceptsRetiredPassesAndRetriesTemporaryErrors() async throws {
        let relay = PushRelayClient(base: URL(string: "https://push.example.com")!, session: stubSession)
        for code in ["pass_expired", "pass_revoked", "bad_pass"] {
            respond(400, "{\"error\":\"\(code)\"}")
            try await relay.unregister(pass: "p1.old.pass")
        }
        for (status, expected) in [(429, PushRelayError.server(429)), (503, .server(503))] {
            respond(status, "temporary failure")
            do {
                try await relay.unregister(pass: "p1.old.pass")
                XCTFail("Temporary unregister failures must remain retryable")
            } catch {
                XCTAssertEqual(error as? PushRelayError, expected)
            }
        }
    }

    private func assertRelayThrows(_ relay: PushRelayClient, _ expected: PushRelayError, line: UInt = #line) async {
        do {
            _ = try await relay.register(deviceToken: "a", startToken: "b", env: "sandbox")
            XCTFail("expected \(expected)", line: line)
        } catch {
            XCTAssertEqual(error as? PushRelayError, expected, line: line)
        }
    }

    // MARK: - Approval action → requests

    // Routes by path: the pending list first, then the decision.
    private func respondApprovals(pending: [String], approve: (Int, String) = (200, #"{"ok":true}"#)) {
        let list = pending.map { #"{"id":"\#($0)","toolName":"send_email","summary":"Email Alex","status":"pending","createdAt":"2026-11-21T12:00:00.625Z"}"# }
            .joined(separator: ",")
        StubProtocol.handler = { request in
            let path = request.url?.path ?? ""
            var reply: (Int, String) = (404, "{}")
            if path == "/pending-actions" { reply = (200, #"{"actions":[\#(list)]}"#) }
            if path.hasSuffix("/approve") { reply = approve }
            if path.hasSuffix("/deny") { reply = (200, #"{"id":"act_1","status":"denied"}"#) }
            return (HTTPURLResponse(url: request.url!, statusCode: reply.0, httpVersion: nil, headerFields: nil)!, Data(reply.1.utf8))
        }
    }

    func testApproveChecksTheActionIsStillPendingThenApproves() async throws {
        respondApprovals(pending: ["act_1"])
        let outcome = await ApprovalActionSender.decide(.approve(actionId: "act_1"), client: makeClient())
        XCTAssertEqual(outcome, .approved)
        let request = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/pending-actions/act_1/approve")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-OpenAGI-Node-ID"), "mobile:abc")
    }

    func testDenyChecksTheActionIsStillPendingThenDenies() async throws {
        respondApprovals(pending: ["act_1"])
        let outcome = await ApprovalActionSender.decide(.deny(actionId: "act_1"), client: makeClient())
        XCTAssertEqual(outcome, .denied)
        XCTAssertEqual(StubProtocol.lastRequest?.url?.path, "/pending-actions/act_1/deny")
    }

    func testAnActionNoLongerPendingIsNeverSent() async throws {
        respondApprovals(pending: ["act_other"])
        let outcome = await ApprovalActionSender.decide(.approve(actionId: "act_1"), client: makeClient())
        XCTAssertEqual(outcome, .notPending)
        XCTAssertEqual(StubProtocol.lastRequest?.url?.path, "/pending-actions", "only the check was made")
    }

    func testApproveThatRanAndFailedSaysWhy() async throws {
        respondApprovals(pending: ["act_1"], approve: (400, #"{"ok":false,"error":"SMTP refused"}"#))
        let outcome = await ApprovalActionSender.decide(.approve(actionId: "act_1"), client: makeClient())
        XCTAssertEqual(outcome, .failed("SMTP refused"))
        respondApprovals(pending: ["act_1"], approve: (409, #"{"error":"action already approved"}"#))
        let raced = await ApprovalActionSender.decide(.approve(actionId: "act_1"), client: makeClient())
        XCTAssertEqual(raced, .notPending, "decided elsewhere between the check and the tap")
    }

    @MainActor
    func testCachedDeviceTokenCannotCrossAPNsEnvironments() throws {
        let suite = "push-env-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("old", forKey: "push.deviceToken")
        defaults.set(PushRegistrar.env == "sandbox" ? "production" : "sandbox", forKey: "push.deviceEnvironment")
        XCTAssertFalse(PushRegistrar.localStatus(defaults: defaults).hasDeviceToken)
        let registrar = PushRegistrar(defaults: defaults, session: stubSession)
        registrar.didFailToRegister(error: NSError(domain: "test", code: 3000))
        XCTAssertNotNil(PushRegistrar.localStatus(defaults: defaults).registrationError)
        registrar.didRegister(deviceToken: Data([0xAB]))
        let local = PushRegistrar.localStatus(defaults: defaults)
        XCTAssertTrue(local.hasDeviceToken)
        XCTAssertNil(local.registrationError)
        XCTAssertNotNil(local.tokenReceivedAt)
        XCTAssertEqual(defaults.string(forKey: "push.deviceToken"), "ab")
    }

    func testBroadcastChannelRefusalFallsBackToDeviceOnly() async throws {
        let attempts = OSAllocatedUnfairLock(initialState: 0)
        StubProtocol.handler = { request in
            let first = attempts.withLock { $0 += 1; return $0 == 1 }
            let reply = first ? #"{"error":"channel_TopicDisallowed"}"# : #"{"pass":"p1.alerts.only"}"#
            return (HTTPURLResponse(url: request.url!, statusCode: first ? 502 : 200, httpVersion: nil, headerFields: nil)!,
                    Data(reply.utf8))
        }
        let relay = PushRelayClient(base: URL(string: "https://push.example.com")!, session: stubSession)
        let saved = try await relay.registerForAlerts(deviceToken: "aa01", startToken: "bb02", env: "production")
        XCTAssertFalse(saved.activities)
        XCTAssertEqual(saved.pass, "p1.alerts.only")
        let sent = try body(of: XCTUnwrap(StubProtocol.lastRequest))
        XCTAssertNil(sent["startToken"])
        XCTAssertEqual(sent["env"] as? String, "production")
        XCTAssertNil(sent["activityMode"])
    }

    func testRelayRegisterDecodesOptionalActivityMode() async throws {
        let relay = PushRelayClient(base: URL(string: "https://push.example.com")!, session: stubSession)
        respond(200, #"{"pass":"p1.dir.ect","activityMode":"direct"}"#)
        let direct = try await relay.registerWithMetadata(deviceToken: "aa01", startToken: nil, activityToken: "cc03", env: "production")
        XCTAssertEqual(direct, PushRelayClient.Registration(pass: "p1.dir.ect", activityMode: "direct"))

        respond(200, #"{"pass":"p1.brd.cst","activityMode":"broadcast"}"#)
        let broadcast = try await relay.registerForAlerts(deviceToken: "aa01", startToken: "bb02", env: "production")
        XCTAssertEqual(broadcast.pass, "p1.brd.cst")
        XCTAssertTrue(broadcast.activities)
        XCTAssertEqual(broadcast.activityMode, "broadcast")

        respond(200, #"{"pass":"p1.leg.acy"}"#)
        let legacy = try await relay.registerWithMetadata(deviceToken: "aa01", startToken: "bb02", env: "production")
        XCTAssertEqual(legacy, PushRelayClient.Registration(pass: "p1.leg.acy", activityMode: nil))
    }

    @MainActor
    func testPushRegistrarPersistsAndForwardsActivityModeToDaemon() async throws {
        let suite = "push-activity-mode-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.set("device", forKey: "push.deviceToken")
        defaults.set(PushRegistrar.env, forKey: "push.deviceEnvironment")
        defaults.set("deadbeef", forKey: "push.activityToken")
        let session = stubSession
        defer {
            session.invalidateAndCancel()
            defaults.removePersistentDomain(forName: suite)
            Credentials.clear(); PushPassStore.clear(); PushKeyStore.clear()
        }
        PushPassStore.clear()
        try Credentials(server: URL(string: "https://daemon.example.com")!, nodeID: "mobile:mode", token: "synthetic-token").save()

        let relayCalls = OSAllocatedUnfairLock(initialState: 0)
        let daemonBodies = OSAllocatedUnfairLock(initialState: [Data]())
        StubProtocol.handler = { request in
            let path = request.url?.path ?? ""
            if path == "/v1/register" {
                relayCalls.withLock { $0 += 1 }
                return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                        Data(#"{"pass":"p1.dir.ect","activityMode":"direct"}"#.utf8))
            }
            if path == "/mobile/push" {
                var data = Data()
                if let stream = request.httpBodyStream {
                    stream.open(); defer { stream.close() }
                    var buffer = [UInt8](repeating: 0, count: 1024)
                    while stream.hasBytesAvailable {
                        let read = stream.read(&buffer, maxLength: buffer.count)
                        if read <= 0 { break }
                        data.append(buffer, count: read)
                    }
                } else if let body = request.httpBody {
                    data = body
                }
                let payload = data
                daemonBodies.withLock { $0.append(payload) }
            }
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                    Data(#"{"ok":true}"#.utf8))
        }

        let registrar = PushRegistrar(defaults: defaults, session: session, authorizationStatus: { .authorized })
        await registrar.sync()
        XCTAssertEqual(PushPassStore.load()?.activityMode, "direct")
        XCTAssertEqual(relayCalls.withLock { $0 }, 1)
        let firstData = try XCTUnwrap(daemonBodies.withLock { $0.first })
        let firstDaemonBody = try XCTUnwrap(JSONSerialization.jsonObject(with: firstData) as? [String: Any])
        XCTAssertEqual(firstDaemonBody["activityMode"] as? String, "direct")
        XCTAssertEqual(firstDaemonBody["activities"] as? Bool, true)

        // Second sync takes the .post path without re-registering at the relay
        // and still forwards the persisted activityMode.
        await registrar.sync()
        XCTAssertEqual(relayCalls.withLock { $0 }, 1)
        let postedData = daemonBodies.withLock { $0 }
        XCTAssertEqual(postedData.count, 2)
        let secondDaemonBody = try XCTUnwrap(JSONSerialization.jsonObject(with: postedData[1]) as? [String: Any])
        XCTAssertEqual(secondDaemonBody["activityMode"] as? String, "direct")
        XCTAssertEqual(secondDaemonBody["activities"] as? Bool, true)
    }

    func testSupervisorActivityCountsInfraBlockedAndAuthoritativeWatchGroup() throws {
        let infraOnly = FleetThread(
            key: "codex:infra-1",
            title: "Infra outage",
            state: "infra-blocked",
            reason: "blocked: bb3",
            blockers: []
        )
        let stateWithoutWatch = FleetState(snapshot: FleetSnapshot(at: now, threads: [infraOnly]))
        let plainWithoutWatch = SupervisorActivityPlaintext.from(fleetState: stateWithoutWatch, now: now)
        XCTAssertEqual(plainWithoutWatch.counts.blocked, 1)
        XCTAssertEqual(plainWithoutWatch.rows.first?.group, "blocked")
        XCTAssertEqual(plainWithoutWatch.rows.first?.step, "blocked: bb3")
        XCTAssertEqual(plainWithoutWatch.headline, "1 blocked")

        let decodedThread = try ProtocolDecoder.json.decode(FleetThread.self, from: Data(#"""
        {
          "key": "claude:watch-1",
          "title": "Build host down",
          "state": "stopped",
          "blockers": [],
          "watch": {
            "group": "blocked",
            "waitingOn": "BuildBot3",
            "since": "2026-10-15T12:00:00Z"
          }
        }
        """#.utf8))
        let mutedThread = try ProtocolDecoder.json.decode(FleetThread.self, from: Data(#"""
        {
          "key": "claude:muted-1",
          "title": "Muted failure",
          "state": "infra-blocked",
          "blockers": ["should be ignored"],
          "watch": {
            "group": "quiet"
          }
        }
        """#.utf8))
        let pushOnlyThread = FleetThread(
            key: "claude:push-1",
            title: "Held card",
            state: "needs-human",
            watch: FleetWatch(group: "push")
        )
        let watchState = FleetState(snapshot: FleetSnapshot(at: now, threads: [decodedThread, mutedThread, pushOnlyThread]))
        let watchPlain = SupervisorActivityPlaintext.from(fleetState: watchState, now: now)
        XCTAssertEqual(watchPlain.counts.blocked, 1)
        XCTAssertEqual(watchPlain.counts.you, 0)
        XCTAssertEqual(watchPlain.counts.working, 0)
        XCTAssertEqual(watchPlain.counts.waiting, 0)
        XCTAssertEqual(watchPlain.rows.map(\.key), ["claude:watch-1"])
        XCTAssertEqual(watchPlain.rows.first?.group, "blocked")
        XCTAssertEqual(watchPlain.rows.first?.step, "BuildBot3")
        XCTAssertEqual(watchPlain.rows.first?.since, "2026-10-15T12:00:00Z")
    }

    func testDaemonRegisterAndUnregister() async throws {
        respond(200, #"{"ok":true}"#)
        let client = makeClient()
        let result = try await client.registerPush(pass: "p1.x.y", key: "SMOleUn2o5oqGjAszy9JO7-tK3avgOZmkjI34rcEBsM",
                                                   env: "production", activities: false, alerts: false)
        XCTAssertEqual(result, PushRegistrationResult(renew: false), "an older daemon sends no renew")
        var request = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/mobile/push")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer " + String(repeating: "a", count: 43))
        let sent = try body(of: request)
        XCTAssertEqual(sent["pass"] as? String, "p1.x.y")
        XCTAssertEqual(sent["key"] as? String, "SMOleUn2o5oqGjAszy9JO7-tK3avgOZmkjI34rcEBsM")
        XCTAssertEqual(sent["env"] as? String, "production")
        XCTAssertEqual(sent["activities"] as? Bool, false)
        XCTAssertEqual(sent["alerts"] as? Bool, false)
        XCTAssertEqual(sent["questions"] as? Bool, true, "Needs You is independently enabled")
        XCTAssertEqual(sent["approvals"] as? Bool, true, "this build acts on approval alerts")
        XCTAssertEqual(sent["outcomes"] as? Bool, true, "this build shows verified-outcome alerts")
        XCTAssertEqual(sent["previews"] as? String, "full")
        XCTAssertEqual(sent["messages"] as? Bool, true)
        XCTAssertEqual(sent.count, 10)

        respond(200, #"{"ok":true,"renew":true}"#)
        let renew = try await client.registerPush(pass: "p1.x.y", key: "k", env: "sandbox", activities: true, alerts: true, activityMode: "direct")
        XCTAssertEqual(renew, PushRegistrationResult(renew: true))
        let second = try body(of: XCTUnwrap(StubProtocol.lastRequest))
        XCTAssertEqual(second["activities"] as? Bool, true)
        XCTAssertEqual(second["alerts"] as? Bool, true)
        XCTAssertEqual(second["activityMode"] as? String, "direct")
        XCTAssertEqual(second.count, 11)

        respond(200, #"{"ok":true,"renew":false}"#)
        _ = try await client.registerPush(pass: "p1.x.y", key: "k", env: "sandbox", activities: true, alerts: true, activityMode: "broadcast")
        let third = try body(of: XCTUnwrap(StubProtocol.lastRequest))
        XCTAssertEqual(third["activityMode"] as? String, "broadcast")

        respond(200, #"{"ok":true,"renew":false}"#)

        try await client.unregisterPush()
        request = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(request.httpMethod, "DELETE")
        XCTAssertEqual(request.url?.path, "/mobile/push")
    }

    func testPushStatusKeepsTheRejectionWhenTheRegistrationIsGone() async throws {
        respond(200, #"{"registered":false,"sendingEnabled":true,"delivery":{"attemptedAt":"2026-12-13T21:00:00.123Z","type":"alert","result":"gone","error":"BadDeviceToken","apnsId":"request-42"}}"#)
        let status = try await makeClient().pushRegistrationStatus()
        XCTAssertFalse(status.registered)
        XCTAssertEqual(status.sendingEnabled, true)
        XCTAssertNotNil(status.delivery?.attemptedAt)
        XCTAssertEqual(status.delivery?.error, "BadDeviceToken")
        XCTAssertEqual(status.delivery?.apnsId, "request-42")
    }

    func testPushStatusReadbackDoesNotNeedTheRelayPass() async throws {
        respond(200, #"{"registered":true,"updatedAt":"2026-12-13T21:00:00Z","alerts":true,"questions":true,"approvals":true,"outcomes":true,"activities":true,"previews":"full","renew":false,"noLiveActivity":false,"activityRunning":false}"#)
        let status = try await makeClient().pushRegistrationStatus()
        XCTAssertTrue(status.registered)
        XCTAssertTrue(status.alerts)
        XCTAssertTrue(status.questions)
        XCTAssertTrue(status.approvals)
        XCTAssertTrue(status.outcomes)
        XCTAssertEqual(status.previews, "full")
        XCTAssertEqual(StubProtocol.lastRequest?.url?.path, "/mobile/push/status")
    }

    @MainActor
    func testNotificationPreferencesDefaultToActionableFullDelivery() {
        let defaults = UserDefaults(suiteName: "push-preferences-\(UUID().uuidString)")!
        let preferences = PushRegistrar.preferences(defaults: defaults)
        XCTAssertTrue(preferences.alerts)
        XCTAssertTrue(preferences.approvals)
        XCTAssertTrue(preferences.outcomes)
        XCTAssertTrue(preferences.activities)
        XCTAssertEqual(preferences.previews, "full")

        defaults.set("private", forKey: PushRegistrar.previewsKey)
        XCTAssertEqual(PushRegistrar.preferences(defaults: defaults).previews, "private")
    }

    func testRelayURLOverride() {
        XCTAssertEqual(PushRelayClient.configuredURL(info: nil), PushRelayClient.defaultURL)
        XCTAssertEqual(PushRelayClient.configuredURL(info: ["OpenAGIPushRelay": ""]), PushRelayClient.defaultURL)
        XCTAssertEqual(PushRelayClient.configuredURL(info: ["OpenAGIPushRelay": "https://relay.example.com"]),
                       URL(string: "https://relay.example.com"))
        XCTAssertEqual(PushRelayClient.configuredURL(info: ["OpenAGIPushRelay": "http://relay.example.com"]),
                       PushRelayClient.defaultURL, "plain http only for loopback")
        XCTAssertEqual(PushRelayClient.configuredURL(info: ["OpenAGIPushRelay": "http://localhost:8787"]),
                       URL(string: "http://localhost:8787"))
        XCTAssertEqual(PushRelayClient.defaultURL.absoluteString, "https://push.openagi.sh")
    }

    func testRegistrationSignatureChangesWithEveryInput() {
        let relay = PushRelayClient.defaultURL
        let base = PushRegistrar.signature(deviceToken: "d", startToken: "s", env: "sandbox", relay: relay)
        XCTAssertEqual(base, PushRegistrar.signature(deviceToken: "d", startToken: "s", env: "sandbox", relay: relay))
        XCTAssertFalse(base.contains("d\n"), "hashed, not the raw tokens")
        let variants = [
            PushRegistrar.signature(deviceToken: "d2", startToken: "s", env: "sandbox", relay: relay),
            PushRegistrar.signature(deviceToken: "d", startToken: "s2", env: "sandbox", relay: relay),
            PushRegistrar.signature(deviceToken: "d", startToken: nil, env: "sandbox", relay: relay),
            PushRegistrar.signature(deviceToken: "d", startToken: "s", env: "production", relay: relay),
            PushRegistrar.signature(deviceToken: "d", startToken: "s", env: "sandbox", relay: URL(string: "https://relay.example.com")!)
        ]
        XCTAssertEqual(Set(variants + [base]).count, 6)
    }

    // MARK: - Registration steps

    private let now = Date(timeIntervalSince1970: 1_792_065_600)

    func testNothingHappensUnpairedOrWithoutADeviceToken() {
        let stored = PushPassStore.Stored(pass: "p1.a", signature: "sig", mintedAt: now)
        XCTAssertEqual(PushRegistrar.step(paired: false, signature: "sig", stored: stored, now: now), .idle)
        XCTAssertEqual(PushRegistrar.step(paired: true, signature: nil, stored: stored, now: now), .idle)
    }

    func testFirstRegistrationAsksTheRelay() {
        XCTAssertEqual(PushRegistrar.step(paired: true, signature: "sig", stored: nil, now: now), .register(replacing: nil))
    }

    // Same tokens: every sync re-posts the stored pass to the daemon (it may
    // have lost the record), and never mints a second relay channel.
    func testUnchangedRegistrationRepostsTheStoredPass() {
        let stored = PushPassStore.Stored(pass: "p1.a", signature: "sig", mintedAt: now.addingTimeInterval(-6 * 86_400))
        XCTAssertEqual(PushRegistrar.step(paired: true, signature: "sig", stored: stored, now: now), .post(pass: "p1.a"))
    }

    // A token changed (rotation, Live Activities turned on or off):
    // re-register and retire the old pass.
    func testChangedTokensReRegisterAndRetireTheOldPass() {
        let stored = PushPassStore.Stored(pass: "p1.old", signature: "old-sig", mintedAt: now)
        XCTAssertEqual(PushRegistrar.step(paired: true, signature: "new-sig", stored: stored, now: now), .register(replacing: "p1.old"))
    }

    // Re-minted every 7 days (the relay expires passes at 30), and whenever
    // the stored pass has no mint date: saved by an older build, or marked
    // after the daemon answered renew.
    func testOldOrUndatedPassIsReminted() {
        let weekOld = PushPassStore.Stored(pass: "p1.old", signature: "sig", mintedAt: now.addingTimeInterval(-7 * 86_400))
        XCTAssertEqual(PushRegistrar.step(paired: true, signature: "sig", stored: weekOld, now: now), .register(replacing: "p1.old"))
        let undated = PushPassStore.Stored(pass: "p1.old", signature: "sig")
        XCTAssertEqual(PushRegistrar.step(paired: true, signature: "sig", stored: undated, now: now), .register(replacing: "p1.old"))
    }

    func testDaemonRenewMintsOnlyForAPassNotJustMinted() {
        XCTAssertTrue(PushRegistrar.shouldRenew(daemonSaysRenew: true, justMinted: false))
        XCTAssertFalse(PushRegistrar.shouldRenew(daemonSaysRenew: true, justMinted: true))
        XCTAssertFalse(PushRegistrar.shouldRenew(daemonSaysRenew: false, justMinted: false))
    }

    func testAlertsFollowNotificationPermission() {
        XCTAssertTrue(PushRegistrar.alertsAllowed(.authorized))
        XCTAssertTrue(PushRegistrar.alertsAllowed(.provisional))
        XCTAssertTrue(PushRegistrar.alertsAllowed(.ephemeral))
        XCTAssertFalse(PushRegistrar.alertsAllowed(.denied))
        XCTAssertFalse(PushRegistrar.alertsAllowed(.notDetermined))
    }

    func testPassStoreRoundTripsThroughTheKeychain() {
        PushPassStore.clear()
        defer { PushPassStore.clear() }
        XCTAssertNil(PushPassStore.load())
        PushPassStore.save(.init(pass: "p1.x", signature: "s1"))
        XCTAssertEqual(PushPassStore.load(), .init(pass: "p1.x", signature: "s1"))
        PushPassStore.save(.init(pass: "p1.y", signature: "s2", mintedAt: now, retire: "p1.x"))
        XCTAssertEqual(PushPassStore.load(), .init(pass: "p1.y", signature: "s2", mintedAt: now, retire: "p1.x"))
        let retiring = PushPassStore.Stored(pass: "p1.y", signature: "s2", mintedAt: now,
                                           retire: "p1.x", retiringActivityIDs: ["old-activity"], activityMode: "direct")
        XCTAssertTrue(PushPassStore.save(retiring))
        let loaded = PushPassStore.load()
        XCTAssertEqual(loaded?.retiringActivityIDs, ["old-activity"],
                       "relaunch must retain the old IDs rather than capture a new activity")
        XCTAssertEqual(loaded?.activityMode, "direct")
        let legacy = Data(#"{"pass":"p1.old","signature":"s1"}"#.utf8)
        XCTAssertNil(try? JSONDecoder().decode(PushPassStore.Stored.self, from: legacy).retiringActivityIDs)
        XCTAssertNil(try? JSONDecoder().decode(PushPassStore.Stored.self, from: legacy).activityMode)
    }

    // forget() bumps the generation and marks the node forgotten; an
    // in-flight sync must stop at its next step.
    func testSyncStopsOnceForgottenOrRepaired() {
        XCTAssertTrue(PushRegistrar.isCurrent(started: 3, now: 3, startedNodeID: "n", currentNodeID: "n", forgotten: []))
        XCTAssertFalse(PushRegistrar.isCurrent(started: 3, now: 4, startedNodeID: "n", currentNodeID: "n", forgotten: []),
                       "forget ran since the sync started")
        XCTAssertFalse(PushRegistrar.isCurrent(started: 3, now: 3, startedNodeID: "n", currentNodeID: "n", forgotten: ["n"]),
                       "node already forgotten, credentials not cleared yet")
        XCTAssertFalse(PushRegistrar.isCurrent(started: 3, now: 3, startedNodeID: "n", currentNodeID: nil, forgotten: []),
                       "credentials gone")
        XCTAssertFalse(PushRegistrar.isCurrent(started: 3, now: 3, startedNodeID: "n", currentNodeID: "m", forgotten: []),
                       "re-paired to another node")
    }

    @MainActor
    func testFailedRenewalSaveDoesNotStartAnotherDaemonRequest() async throws {
        let suite = "push-renew-test-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.set("device", forKey: "push.deviceToken")
        defaults.set(PushRegistrar.env, forKey: "push.deviceEnvironment")
        defer {
            defaults.removePersistentDomain(forName: suite)
            Credentials.clear(); PushPassStore.clear(); PushKeyStore.clear()
        }
        try Credentials(server: URL(string: "https://daemon.example.com")!, nodeID: "mobile:renew", token: "token").save()
        let signature = PushRegistrar.signature(deviceToken: "device", startToken: nil, env: PushRegistrar.env,
                                                 relay: PushRelayClient.configuredURL())
        XCTAssertTrue(PushPassStore.save(.init(pass: "p1.fresh.pass", signature: signature, mintedAt: Date())))
        let requests = OSAllocatedUnfairLock(initialState: 0)
        StubProtocol.handler = { request in
            requests.withLock { $0 += 1 }
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                    Data(#"{"ok":true,"renew":true}"#.utf8))
        }
        var writes = 0
        let session = stubSession
        defer { session.invalidateAndCancel() }
        let registrar = PushRegistrar(defaults: defaults, session: session,
                                      savePass: { _ in writes += 1; return false },
                                      authorizationStatus: { .authorized })
        let finished = expectation(description: "failed persistence stops immediate renewal")
        let syncing = Task { await registrar.sync(); finished.fulfill() }
        let result = await XCTWaiter.fulfillment(of: [finished], timeout: 2)
        syncing.cancel()
        XCTAssertEqual(result, .completed)
        XCTAssertEqual(writes, 1)
        XCTAssertEqual(requests.withLock { $0 }, 1)
        XCTAssertNotNil(PushPassStore.load()?.mintedAt, "the durable previous record remains intact")
    }

    @MainActor
    func testEmbeddedAgentDoesNotRegisterWithThePushRelay() async throws {
        let suite = "push-embedded-test-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.set("device", forKey: "push.deviceToken")
        defaults.set(PushRegistrar.env, forKey: "push.deviceEnvironment")
        let session = stubSession
        defer {
            session.invalidateAndCancel()
            defaults.removePersistentDomain(forName: suite)
            Credentials.clear()
        }
        try Credentials(server: URL(string: "http://127.0.0.1:12345")!, nodeID: "mobile:local", token: "test-token").save()
        StubProtocol.lastRequest = nil
        respond(200, #"{"pass":"p1.unexpected.pass"}"#)
        await PushRegistrar(defaults: defaults, session: session).sync()
        XCTAssertNil(StubProtocol.lastRequest, "the phone agent uses local digests, not a remote push channel")
    }

    @MainActor
    func testCancellingOneWaiterKeepsTheOtherRegistrationAndFollowup() async throws {
        let suite = "push-waiter-test-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.set("device", forKey: "push.deviceToken")
        defaults.set(PushRegistrar.env, forKey: "push.deviceEnvironment")
        let session = stubSession
        defer {
            session.invalidateAndCancel()
            defaults.removePersistentDomain(forName: suite)
            Credentials.clear(); PushPassStore.clear(); PushKeyStore.clear()
        }
        try Credentials(server: URL(string: "https://daemon.example.com")!, nodeID: "mobile:waiter", token: "synthetic-token").save()
        let signature = PushRegistrar.signature(deviceToken: "device", startToken: nil, env: PushRegistrar.env,
                                                 relay: PushRelayClient.configuredURL())
        XCTAssertTrue(PushPassStore.save(.init(pass: "p1.waiter.pass", signature: signature, mintedAt: Date())))
        let requests = OSAllocatedUnfairLock(initialState: 0)
        StubProtocol.handler = { request in
            requests.withLock { $0 += 1 }
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(#"{"ok":true}"#.utf8))
        }
        let started = expectation(description: "first caller is checking permissions")
        var permission: CheckedContinuation<UNAuthorizationStatus, Never>?
        var passes = 0
        let registrar = PushRegistrar(defaults: defaults, session: session, authorizationStatus: {
            passes += 1
            if passes == 1 {
                started.fulfill()
                return await withCheckedContinuation { permission = $0 }
            }
            return .authorized
        })
        let first = Task { await registrar.sync() }
        let entered = await XCTWaiter.fulfillment(of: [started], timeout: 2)
        XCTAssertEqual(entered, .completed)
        let joined = expectation(description: "second caller joined")
        let second = Task { joined.fulfill(); await registrar.sync() }
        let joining = await XCTWaiter.fulfillment(of: [joined], timeout: 2)
        XCTAssertEqual(joining, .completed)
        second.cancel()
        await Task.yield()
        permission?.resume(returning: .authorized)
        await first.value
        await second.value
        XCTAssertEqual(requests.withLock { $0 }, 2, "the active caller and coalesced followup must both finish")
    }

    @MainActor
    func testCancelledUnsavedFreshPassIsRetiredOutsideTheCancelledTask() async throws {
        let suite = "push-retirement-test-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.set("device", forKey: "push.deviceToken")
        defaults.set(PushRegistrar.env, forKey: "push.deviceEnvironment")
        let session = stubSession
        defer {
            session.invalidateAndCancel()
            defaults.removePersistentDomain(forName: suite)
            Credentials.clear(); PushPassStore.clear(); PushKeyStore.clear()
        }
        PushPassStore.clear()
        try Credentials(server: URL(string: "https://daemon.example.com")!, nodeID: "mobile:retire", token: "synthetic-token").save()
        let requests = OSAllocatedUnfairLock(initialState: [String]())
        StubProtocol.handler = { request in
            requests.withLock { $0.append(request.url!.path) }
            let body = request.url?.path == "/v1/register" ? #"{"pass":"p1.unsaved.pass"}"# : #"{"ok":true}"#
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
        var syncing: Task<Void, Never>?
        let registrar = PushRegistrar(defaults: defaults, session: session, savePass: { _ in
            syncing?.cancel()
            return false
        })
        syncing = Task { await registrar.sync() }
        await syncing?.value
        XCTAssertEqual(requests.withLock { $0 }, ["/v1/register", "/v1/unregister"])
        XCTAssertNil(PushPassStore.load())
    }

    @MainActor
    func testBackgroundCancellationStopsAnAwaitedPushRegistration() async throws {
        let suite = "push-cancel-test-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.set("device", forKey: "push.deviceToken")
        defaults.set(PushRegistrar.env, forKey: "push.deviceEnvironment")
        let started = expectation(description: "relay registration started")
        let stopped = expectation(description: "relay registration cancelled")
        let finished = expectation(description: "background synchronization returned")
        SuspendedPushSyncProtocol.started = started
        SuspendedPushSyncProtocol.stopped = stopped
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SuspendedPushSyncProtocol.self]
        let session = URLSession(configuration: config)
        defer {
            session.invalidateAndCancel()
            defaults.removePersistentDomain(forName: suite)
            Credentials.clear(); PushPassStore.clear(); PushKeyStore.clear()
            SuspendedPushSyncProtocol.started = nil; SuspendedPushSyncProtocol.stopped = nil
        }
        PushPassStore.clear()
        try Credentials(server: URL(string: "https://daemon.example.com")!, nodeID: "mobile:cancel", token: "token").save()
        let registrar = PushRegistrar(defaults: defaults, session: session)
        let refreshing = Task { await registrar.sync(); finished.fulfill() }
        let entered = await XCTWaiter.fulfillment(of: [started], timeout: 2)
        refreshing.cancel()
        XCTAssertEqual(entered, .completed)
        let cancelled = await XCTWaiter.fulfillment(of: [stopped, finished], timeout: 2)
        XCTAssertEqual(cancelled, .completed)
        XCTAssertNil(PushPassStore.load(), "cancelled registration cannot persist or post a pass")
    }

    func testBackgroundRefreshExpirationCompletesOnlyOnce() {
        let outcomes = OSAllocatedUnfairLock(initialState: [Bool]())
        let completion = BackgroundRefreshCompletion { success in outcomes.withLock { $0.append(success) } }
        completion.finish(success: false)
        completion.finish(success: true)
        completion.finish(success: false)
        XCTAssertEqual(outcomes.withLock { $0 }, [false])
    }

    // Regression for TestFlight builds 2130/2162/2165 background crashes:
    // BGTaskScheduler (`using: nil`) calls both launchHandler and
    // expirationHandler on a private background serial queue. Calling them
    // off the main thread must never trap on a Swift 6 @MainActor assertion.
    @MainActor
    func testBackgroundRefreshLaunchAndExpirationRunSafelyOnBackgroundQueue() async {
        let registeredID = OSAllocatedUnfairLock<String?>(initialState: nil)
        let registeredQueueWasNil = OSAllocatedUnfairLock(initialState: false)
        let launchedOffMain = OSAllocatedUnfairLock(initialState: false)
        let rescheduled = OSAllocatedUnfairLock(initialState: 0)
        let done = expectation(description: "background refresh completes")

        var capturedHandler: (@Sendable (any BackgroundRefreshTask) -> Void)?
        let ok = OpenAGIApp.registerBackgroundRefresh(
            register: { identifier, queue, handler in
                registeredID.withLock { $0 = identifier }
                registeredQueueWasNil.withLock { $0 = (queue == nil) }
                capturedHandler = handler
                return true
            },
            handle: { task in
                launchedOffMain.withLock { $0 = !Thread.isMainThread }
                OpenAGIApp.handleBackgroundRefresh(
                    task,
                    reschedule: { rescheduled.withLock { $0 += 1 } },
                    work: { true }
                )
            }
        )
        XCTAssertTrue(ok)
        XCTAssertEqual(registeredID.withLock { $0 }, OpenAGIApp.refreshTaskIdentifier)
        XCTAssertTrue(registeredQueueWasNil.withLock { $0 })
        guard let launchHandler = capturedHandler else { return XCTFail("missing launch handler") }

        let backgroundQueue = DispatchQueue(label: "sh.openagi.test.bgtask")
        let task = FakeBackgroundRefreshTask { _ in done.fulfill() }
        backgroundQueue.async {
            launchHandler(task)
        }
        let completed = await XCTWaiter.fulfillment(of: [done], timeout: 5)
        XCTAssertEqual(completed, .completed)
        XCTAssertTrue(launchedOffMain.withLock { $0 })
        XCTAssertEqual(rescheduled.withLock { $0 }, 1)
        XCTAssertEqual(task.completions, [true])

        // Expiration fired on a background queue must also run without trapping,
        // cancel the in-flight work, and finish with success == false once.
        let started = expectation(description: "long refresh started")
        let cancelled = expectation(description: "long refresh cancelled")
        let expiredDone = expectation(description: "expired task completed")
        let expiredOffMain = OSAllocatedUnfairLock(initialState: false)
        let expiringTask = FakeBackgroundRefreshTask { _ in expiredDone.fulfill() }
        backgroundQueue.async {
            OpenAGIApp.handleBackgroundRefresh(
                expiringTask,
                reschedule: { rescheduled.withLock { $0 += 1 } },
                work: {
                    started.fulfill()
                    do { try await Task.sleep(for: .seconds(30)) } catch { cancelled.fulfill(); return false }
                    return true
                }
            )
        }
        let didStart = await XCTWaiter.fulfillment(of: [started], timeout: 5)
        XCTAssertEqual(didStart, .completed)
        backgroundQueue.async {
            expiredOffMain.withLock { $0 = !Thread.isMainThread }
            expiringTask.expirationHandler?()
        }
        let didCancel = await XCTWaiter.fulfillment(of: [cancelled, expiredDone], timeout: 5)
        XCTAssertEqual(didCancel, .completed)
        XCTAssertTrue(expiredOffMain.withLock { $0 })
        XCTAssertEqual(expiringTask.completions, [false])
    }

    @MainActor
    func testNotificationCallbacksResumeSafelyFromBackgroundQueue() async {
        let authCompleted = expectation(description: "notification auth callback finished")
        PushRegistrar.requestNotificationAuthorization(
            request: { _, completion in
                DispatchQueue.global().async { completion(true, nil) }
            },
            onComplete: { authCompleted.fulfill() }
        )
        let authResult = await XCTWaiter.fulfillment(of: [authCompleted], timeout: 5)
        XCTAssertEqual(authResult, .completed)

        let content = UNMutableNotificationContent()
        content.title = "Test"
        let request = UNNotificationRequest(identifier: "bg-callback-test", content: content, trigger: nil)
        await ApprovalActionSender.addNotification(request) { _, completion in
            DispatchQueue.global().async { completion(nil) }
        }

        let entries = await SupervisorAnswerSender.deliveredNotificationEntries { completion in
            DispatchQueue.global().async { completion([]) }
        }
        XCTAssertTrue(entries.isEmpty)
    }

    @MainActor
    func testForgettingDoesNotWaitForUnresponsivePushCleanup() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [UnresponsivePushCleanupProtocol.self]
        let session = URLSession(configuration: config)
        let cleanupFinished = expectation(description: "both captured passes finish retiring")
        cleanupFinished.expectedFulfillmentCount = 2
        UnresponsivePushCleanupProtocol.prepare { cleanupFinished.fulfill() }
        defer {
            UnresponsivePushCleanupProtocol.release()
            PushPassStore.clear()
            PushKeyStore.clear()
        }
        _ = try PushKeyStore.loadOrCreate()
        XCTAssertTrue(PushPassStore.save(.init(pass: "p1.current.pass", signature: "s",
                                               retire: "p1.old.pass")))
        let client = DaemonClient(server: URL(string: "https://daemon.example.com")!, nodeID: "mobile:old",
                                  token: "old-token", session: session)
        let relay = PushRelayClient(base: URL(string: "https://push.example.com")!, session: session)
        let registrar = PushRegistrar()
        let finished = expectation(description: "local cleanup lets credential revocation continue")
        let forgetting = Task {
            await registrar.forget(client: client, relay: relay)
            XCTAssertNil(PushPassStore.load())
            XCTAssertNil(PushKeyStore.load())
            finished.fulfill()
        }
        let result = await XCTWaiter.fulfillment(of: [finished], timeout: 5)
        XCTAssertEqual(result, .completed)
        // Keep the relay blocked until the local-cleanup assertion is made,
        // then drain both requests before invalidating their session.
        UnresponsivePushCleanupProtocol.release()
        await forgetting.value
        let cleanupResult = await XCTWaiter.fulfillment(of: [cleanupFinished], timeout: 5)
        XCTAssertEqual(cleanupResult, .completed)
        if cleanupResult == .completed { session.finishTasksAndInvalidate() }
    }

    // MARK: - Background assertion

    @MainActor
    func testBackgroundTaskEndsOnceWhenItExpires() {
        var expiration: (@MainActor () -> Void)?
        var ended: [UIBackgroundTaskIdentifier] = []
        var expired = 0
        let guardTask = BackgroundTaskGuard(beginTask: { handler in expiration = handler; return UIBackgroundTaskIdentifier(rawValue: 7) },
                                            endTask: { ended.append($0) })
        guardTask.begin { expired += 1 }
        expiration?()
        guardTask.end()
        XCTAssertEqual(expired, 1)
        XCTAssertEqual(ended, [UIBackgroundTaskIdentifier(rawValue: 7)])
    }

    @MainActor
    func testBackgroundTaskEndsOnceOnTheNormalPath() {
        var ended = 0
        let guardTask = BackgroundTaskGuard(beginTask: { _ in UIBackgroundTaskIdentifier(rawValue: 9) },
                                            endTask: { _ in ended += 1 })
        guardTask.begin {}
        guardTask.end()
        guardTask.end()
        XCTAssertEqual(ended, 1)
    }

    // MARK: - Duplicate Live Activities

    func testOnlyTheNewestActivitySurvives() {
        XCTAssertEqual(PushRegistrar.activityIDsToEnd(current: ["late"], firstSeen: [:], enabled: false), ["late"],
                       "a start already in flight when the owner turned Live off must also be dismissed")
        XCTAssertEqual(PushRegistrar.activityIDsToEnd(current: [], firstSeen: [:]), [])
        XCTAssertEqual(PushRegistrar.activityIDsToEnd(current: ["a"], firstSeen: [:]), [])
        // Never seen start in this process: the system's last one wins.
        XCTAssertEqual(PushRegistrar.activityIDsToEnd(current: ["a", "b", "c"], firstSeen: [:]), ["a", "b"])
        // Seen start here: the latest seen wins over system order.
        XCTAssertEqual(PushRegistrar.activityIDsToEnd(current: ["b", "a", "c"], firstSeen: ["c": 0, "b": 1]), ["a", "c"])
        XCTAssertEqual(PushRegistrar.activityIDsToEnd(current: ["x", "y"], firstSeen: ["x": 3]), ["y"])
    }

    func testHexToken() {
        XCTAssertEqual(Data([0x00, 0xAB, 0x0F]).hexString, "00ab0f")
    }
}

// The daemon answers, but relay cleanup stays pending until the test releases it.
private final class UnresponsivePushCleanupProtocol: URLProtocol {
    private static let condition = NSCondition()
    nonisolated(unsafe) private static var released = false
    nonisolated(unsafe) private static var onRelayResponse: (@Sendable () -> Void)?

    static func prepare(onRelayResponse: @escaping @Sendable () -> Void) {
        condition.lock()
        released = false
        Self.onRelayResponse = onRelayResponse
        condition.unlock()
    }

    static func release() {
        condition.lock()
        released = true
        condition.broadcast()
        condition.unlock()
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let isRelay = request.url?.host != "daemon.example.com"
        Self.condition.lock()
        while isRelay && !Self.released { Self.condition.wait() }
        let onResponse = isRelay ? Self.onRelayResponse : nil
        Self.condition.unlock()
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"ok":true}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
        onResponse?()
    }
    override func stopLoading() {}
}

private final class SuspendedPushSyncProtocol: URLProtocol {
    nonisolated(unsafe) static var started: XCTestExpectation?
    nonisolated(unsafe) static var stopped: XCTestExpectation?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { Self.started?.fulfill() }
    override func stopLoading() { Self.stopped?.fulfill() }
}

// The push key runs through the real keychain in the xctest host, same as
// CredentialsTests, so this proves the ungrouped pattern works for it too.
final class PushKeyStoreTests: XCTestCase {
    override func tearDown() {
        PushKeyStore.clear()
        super.tearDown()
    }

    func testCreateIsStableUntilCleared() throws {
        PushKeyStore.clear()
        XCTAssertNil(PushKeyStore.load())
        let key = try PushKeyStore.loadOrCreate()
        XCTAssertEqual(key.count, 32)
        XCTAssertEqual(PushKeyStore.load(), key)
        XCTAssertEqual(try PushKeyStore.loadOrCreate(), key)
        XCTAssertEqual(key.base64URLEncodedString().count, 43)
        PushKeyStore.clear()
        XCTAssertNil(PushKeyStore.load())
        XCTAssertNotEqual(try PushKeyStore.loadOrCreate(), key)
    }
}

private final class FakeBackgroundRefreshTask: BackgroundRefreshTask, @unchecked Sendable {
    private let lock = NSLock()
    private var _expirationHandler: (() -> Void)?
    private var _completions: [Bool] = []
    private let onComplete: (@Sendable (Bool) -> Void)?

    init(onComplete: (@Sendable (Bool) -> Void)? = nil) {
        self.onComplete = onComplete
    }

    var expirationHandler: (() -> Void)? {
        get { lock.withLock { _expirationHandler } }
        set { lock.withLock { _expirationHandler = newValue } }
    }

    var completions: [Bool] { lock.withLock { _completions } }

    func setTaskCompleted(success: Bool) {
        lock.withLock { _completions.append(success) }
        onComplete?(success)
    }
}
