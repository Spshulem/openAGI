import XCTest
@testable import OpenAGI

// The iPhone Supervisor chat's reply target, end to end through the real
// ChatConversation and DaemonClient against `StubProtocol`
// (DaemonClientTests.swift): which item each message is about, that a retry
// keeps the item it was sent about, that the draft and target survive a
// relaunch, and how a hub from before coding-thread focus is handled.
// Synthetic fixture ids only.
final class SupervisorFocusContinuityTests: XCTestCase {
    private nonisolated(unsafe) static var requests: [URLRequest] = []
    private var directory: URL!
    private let replyStream = "event: delta\ndata: {\"text\":\"Hi\",\"reset\":false}\n\nevent: final\ndata: {\"reply\":\"Hi there\"}\n\n"

    override func setUpWithError() throws {
        Self.requests = []
        StubProtocol.failure = nil
        directory = FileManager.default.temporaryDirectory.appending(path: "focus-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func makeClient() -> DaemonClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        return DaemonClient(server: URL(string: "http://mac.tail1234.ts.net:43210")!, nodeID: "mobile:focus",
                            token: String(repeating: "a", count: 43), session: URLSession(configuration: config))
    }

    private static func body(of request: URLRequest) -> [String: Any] {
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

    // `/message` answers with `respond(body)`; history is a 404 (an empty main).
    private func stub(_ respond: @escaping ([String: Any]) -> (Int, String)) {
        StubProtocol.handler = { request in
            Self.requests.append(request)
            let path = request.url?.path ?? ""
            let (status, text) = path == "/message" ? respond(Self.body(of: request)) : (404, "{}")
            return (HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, Data(text.utf8))
        }
    }

    private var sentBodies: [[String: Any]] {
        Self.requests.filter { $0.url?.path == "/message" }.map(Self.body(of:))
    }

    @MainActor
    private func conversation(_ store: ChatHistoryStore? = nil) -> ChatConversation {
        ChatConversation(thread: .supervisor, client: makeClient(),
                         store: store ?? ChatHistoryStore(thread: "supervisor", directory: directory), nodeID: "mobile:focus")
    }

    @MainActor
    func testEachMessageCarriesTheItemSelectedWhenItWasSent() async {
        stub { _ in (200, self.replyStream) }
        let chat = conversation()
        chat.focusedCardID = "fq_fixture_a"
        await chat.send("What is this decision about?")
        await chat.send("What does that unblock?")
        chat.focusedCardID = "fq_fixture_b"
        await chat.send("And this one?")
        chat.focusedCardID = nil
        chat.focusedThreadKey = "paseo:srv_fixture.thread-1"
        await chat.send("How is this thread going?")

        let bodies = sentBodies
        XCTAssertEqual(bodies.map { $0["focusedCardId"] as? String }, ["fq_fixture_a", "fq_fixture_a", "fq_fixture_b", nil])
        XCTAssertEqual(bodies.map { $0["focusedThreadKey"] as? String }, [nil, nil, nil, "paseo:srv_fixture.thread-1"])
        XCTAssertTrue(bodies.allSatisfy { $0["thread"] as? String == "supervisor" }, "one durable Supervisor conversation")
        XCTAssertTrue(bodies.allSatisfy { $0["conversationId"] == nil }, "the main conversation")
    }

    @MainActor
    func testARetryIsAboutTheItemItWasFirstSentAboutNotTheOneSelectedNow() async throws {
        var calls = 0
        stub { _ in
            calls += 1
            return calls == 1 ? (503, #"{"error":"agent-host-disabled"}"#) : (200, self.replyStream)
        }
        let chat = conversation()
        chat.focusedCardID = "fq_fixture_a"
        await chat.send("Approve the read-only preview?")
        let failed = try XCTUnwrap(chat.messages.last)
        XCTAssertTrue(failed.isFailed)
        chat.focusedCardID = "fq_fixture_b"
        await chat.retry(failed)
        XCTAssertEqual(sentBodies.map { $0["focusedCardId"] as? String }, ["fq_fixture_a", "fq_fixture_a"],
                       "the retry must not act on the card selected since")
    }

    @MainActor
    func testAResendAfterARelaunchKeepsItsTurnsItemSoTheHubSeesTheSameMessage() async throws {
        var calls = 0
        stub { _ in
            calls += 1
            return calls == 1 ? (503, #"{"error":"agent-host-disabled"}"#) : (200, self.replyStream)
        }
        let store = ChatHistoryStore(thread: "supervisor", directory: directory)
        let chat = conversation(store)
        chat.focusedCardID = "fq_fixture_a"
        await chat.send("Approve the read-only preview?")
        chat.enterBackground()

        let reopened = conversation(store)
        reopened.focusedCardID = "fq_fixture_b"
        let failed = try XCTUnwrap(reopened.messages.last(where: { $0.isFailed }))
        await reopened.retry(failed)
        let bodies = sentBodies
        XCTAssertEqual(bodies.map { $0["focusedCardId"] as? String }, ["fq_fixture_a", "fq_fixture_a"])
        XCTAssertEqual(bodies[0]["requestId"] as? String, bodies[1]["requestId"] as? String,
                       "same turn id and same item: the hub's digest matches, no request_conflict")
    }

    @MainActor
    func testAFailedTurnKeepsItsItemEvenAfterManyLaterTurns() async throws {
        var calls = 0
        stub { _ in
            calls += 1
            return calls == 1 ? (503, #"{"error":"agent-host-disabled"}"#) : (200, self.replyStream)
        }
        let chat = conversation()
        chat.focusedCardID = "fq_fixture_a"
        await chat.send("Approve the read-only preview?")
        let failed = try XCTUnwrap(chat.messages.last(where: { $0.isFailed }))
        chat.focusedCardID = nil
        for n in 0..<35 { await chat.send("Later general message \(n)") }
        await chat.retry(failed)
        XCTAssertEqual(sentBodies.last?["focusedCardId"] as? String, "fq_fixture_a",
                       "Try again still goes out about the decision it was written about")
    }

    @MainActor
    func testTheDraftAndReplyTargetSurviveARelaunchAndForgettingClearsThem() async {
        stub { _ in (200, self.replyStream) }
        let store = ChatHistoryStore(thread: "supervisor", directory: directory)
        let chat = conversation(store)
        chat.focusedCardID = "fq_fixture_a"
        chat.selectedCardID = "fq_fixture_a"
        chat.draft = "Half a follow-up about th"
        chat.enterBackground()

        let reopened = conversation(store)
        XCTAssertEqual(reopened.draft, "Half a follow-up about th")
        XCTAssertEqual(reopened.focusedCardID, "fq_fixture_a")
        XCTAssertEqual(reopened.selectedCardID, "fq_fixture_a")

        // Sending clears the saved draft; the target stays for the follow-up.
        reopened.draft = "What does that unblock?"
        XCTAssertTrue(reopened.submitDraft())
        let again = conversation(store)
        XCTAssertEqual(again.draft, "")
        XCTAssertEqual(again.focusedCardID, "fq_fixture_a")

        again.forget()
        XCTAssertNil(conversation(store).focusedCardID)
        XCTAssertEqual(conversation(store).draft, "")
    }

    @MainActor
    func testChatAndSupervisorKeepTheirOwnDrafts() {
        let agent = ChatConversation(thread: .agent, client: makeClient(),
                                     store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:focus")
        let supervisor = conversation()
        agent.draft = "Buy oat milk"
        supervisor.draft = "Ask about the docs deploy"
        agent.enterBackground()
        supervisor.enterBackground()
        XCTAssertEqual(ChatConversation(thread: .agent, client: makeClient(),
                                        store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:focus").draft,
                       "Buy oat milk")
        XCTAssertEqual(conversation().draft, "Ask about the docs deploy")
    }

    @MainActor
    func testAHubFromBeforeThreadFocusGetsTheMessageWithoutTheThread() async {
        stub { body in
            body["focusedThreadKey"] != nil
                ? (400, #"{"error":"node message contains unsupported fields"}"#)
                : (200, self.replyStream)
        }
        let chat = conversation()
        chat.focusedThreadKey = "paseo:srv_fixture.thread-1"
        await chat.send("How is this thread going?")
        XCTAssertEqual(chat.messages.last?.text, "Hi there")
        let bodies = sentBodies
        XCTAssertEqual(bodies.count, 2)
        XCTAssertNotNil(bodies[1]["requestId"], "turn ids are not blamed for the thread key")
        XCTAssertNil(bodies[1]["focusedThreadKey"])
        XCTAssertEqual(bodies[1]["thread"] as? String, "supervisor")
    }
}
