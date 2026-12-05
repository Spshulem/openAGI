import XCTest
@testable import OpenAGI

// The routes this phase added, against `StubProtocol` (DaemonClientTests.swift):
// what each request sends, and how `ChatConversation` behaves end to end --
// sending into a shared thread, merging the daemon's history, surviving a
// relaunch, and degrading on a main from before shared threads.
final class SharedConversationClientTests: XCTestCase {
    private nonisolated(unsafe) static var requests: [URLRequest] = []
    private var directory: URL!

    override func setUpWithError() throws {
        Self.requests = []
        StubProtocol.failure = nil
        directory = FileManager.default.temporaryDirectory.appending(path: "chat-client-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func makeClient() -> DaemonClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        return DaemonClient(
            server: URL(string: "http://mac.tail1234.ts.net:43210")!,
            nodeID: "mobile:abc",
            token: String(repeating: "a", count: 43),
            session: URLSession(configuration: config)
        )
    }

    // Routes by path; records every request so a test can find the one it cares about.
    private func stub(_ routes: [String: (Int, String)]) {
        StubProtocol.handler = { request in
            Self.requests.append(request)
            let (status, body) = routes[request.url?.path ?? ""] ?? (404, #"{"error":"not found"}"#)
            return (HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
    }

    private func body(of request: URLRequest) throws -> [String: Any] {
        let data = try XCTUnwrap(request.httpBodyStream.map { stream -> Data in
            stream.open(); defer { stream.close() }
            var data = Data(); var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            return data
        } ?? request.httpBody)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    private func request(path: String) throws -> URLRequest {
        try XCTUnwrap(Self.requests.last(where: { $0.url?.path == path }), "no request to \(path)")
    }

    private let replyStream = "event: delta\ndata: {\"text\":\"Hi\",\"reset\":false}\n\nevent: final\ndata: {\"reply\":\"Hi there\"}\n\n"

    // MARK: - DaemonClient requests

    func testConversationMessagesRequestsTheThreadPage() async throws {
        stub(["/conversations/supervisor/messages": (200, #"{"thread":"supervisor","messages":[],"nextBefore":null}"#)])
        let page = try await makeClient().conversationMessages(thread: .supervisor, before: "m9", limit: 500)
        XCTAssertTrue(page.messages.isEmpty)
        let sent = try request(path: "/conversations/supervisor/messages")
        XCTAssertEqual(sent.httpMethod, "GET")
        let query = URLComponents(url: sent.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(query.first(where: { $0.name == "limit" })?.value, "100")
        XCTAssertEqual(query.first(where: { $0.name == "before" })?.value, "m9")
    }

    func testConversationMessagesOnAnOlderMainIsNotFound() async {
        stub([:])
        do {
            _ = try await makeClient().conversationMessages(thread: .agent)
            XCTFail("expected a throw")
        } catch let error as DaemonError {
            XCTAssertEqual(error, .notFound)
        } catch { XCTFail("unexpected \(error)") }
    }

    @MainActor
    func testAConversationDraftSurvivesRefreshAndClearsWhenThePairingIsForgotten() async {
        stub(["/conversations/supervisor/messages": (200, #"{"thread":"supervisor","messages":[],"nextBefore":null}"#)])
        let conversation = ChatConversation(thread: .supervisor, client: makeClient(),
            store: ChatHistoryStore(thread: "supervisor", directory: directory), nodeID: "mobile:fixture")
        conversation.draft = "Synthetic unsent draft"

        await conversation.refresh()

        XCTAssertEqual(conversation.historyStatus, .synced)
        XCTAssertEqual(conversation.draft, "Synthetic unsent draft")
        conversation.forget()
        XCTAssertTrue(conversation.draft.isEmpty)
    }

    func testLifelogMomentsSendsDateAndQuery() async throws {
        stub(["/lifelog/moments": (200, #"{"moments":[{"id":"life-1","title":"Standup"}]}"#)])
        let moments = try await makeClient().lifelogMoments(date: "2026-09-28", query: "  ana  ")
        XCTAssertEqual(moments.map(\.id), ["life-1"])
        let query = URLComponents(url: try request(path: "/lifelog/moments").url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(query.first(where: { $0.name == "date" })?.value, "2026-09-28")
        XCTAssertEqual(query.first(where: { $0.name == "query" })?.value, "ana")
    }

    func testLifelogMomentsOmitsAnEmptyQuery() async throws {
        stub(["/lifelog/moments": (200, #"{"moments":[]}"#)])
        _ = try await makeClient().lifelogMoments(date: "2026-09-28", query: " ")
        let names = URLComponents(url: try request(path: "/lifelog/moments").url!, resolvingAgainstBaseURL: false)?
            .queryItems?.map(\.name) ?? []
        XCTAssertFalse(names.contains("query"))
    }

    func testFleetMutationsSendTheContractBodies() async throws {
        let state = #"{"mode":"propose"}"#
        stub([
            "/fleet/api/mode": (200, state),
            "/fleet/api/questions/q1": (200, #"{"delivery":{"status":"sent"},"state":{"mode":"propose"}}"#),
            "/fleet/api/actions/a1/send": (200, #"{"delivery":{"status":"sent"}}"#),
        ])
        let client = makeClient()
        let fresh = try await client.fleetSetMode(.propose)
        XCTAssertEqual(fresh.mode, "propose")
        XCTAssertEqual(try body(of: try request(path: "/fleet/api/mode"))["mode"] as? String, "propose")

        let answered = try await client.fleetAnswer(questionID: "q1", answer: "merge")
        XCTAssertEqual(answered.delivery?.status, "sent")
        XCTAssertEqual(try body(of: try request(path: "/fleet/api/questions/q1"))["answer"] as? String, "merge")

        _ = try await client.fleetDismiss(questionID: "q1")
        XCTAssertEqual(try body(of: try request(path: "/fleet/api/questions/q1"))["dismiss"] as? Bool, true)

        let sent = try await client.fleetSendAction(id: "a1")
        XCTAssertEqual(sent.delivery?.status, "sent")
        XCTAssertEqual(try request(path: "/fleet/api/actions/a1/send").httpMethod, "POST")
    }

    func testSupervisorWalkthroughUsesTheSharedCursorAndIdentity() async throws {
        let response = #"{"active":true,"paused":false,"currentId":"card-1","total":2,"items":[{"id":"card-1","kind":"card","title":"Review PR","summary":"CI is green","cardId":"card-1"},{"id":"q-2","kind":"question","title":"Choose a route","summary":"The agent is waiting","questionId":"q-2"}]}"#
        stub(["/fleet/api/walkthrough": (200, response)])
        let walkthrough = try await makeClient().fleetWalkthrough(operation: "next", expectedId: "card-1")
        XCTAssertEqual(walkthrough.currentId, "card-1")
        let sent = try request(path: "/fleet/api/walkthrough")
        XCTAssertEqual(sent.httpMethod, "POST")
        let json = try body(of: sent)
        XCTAssertEqual(json["operation"] as? String, "next")
        XCTAssertEqual(json["expectedId"] as? String, "card-1")
        XCTAssertEqual(walkthrough.items.map(\.id), ["card-1", "q-2"])
    }

    func testFleetOnADaemonWithoutASupervisorMapsToUnavailable() async {
        stub(["/fleet/api/state": (503, #"{"error":"fleet supervisor disabled"}"#)])
        do {
            _ = try await makeClient().fleetState()
            XCTFail("expected a throw")
        } catch let error as DaemonError {
            XCTAssertTrue(SupervisorFormat.isUnavailable(error))
            XCTAssertEqual(SupervisorFormat.errorCopy(error).headline, "Supervisor isn't running on this daemon.")
        } catch { XCTFail("unexpected \(error)") }
    }

    // MARK: - ChatConversation

    private let newestPage = #"{"thread":"agent","messages":[{"id":"m3","role":"user","text":"Recent question","at":"2026-09-28T15:40:00Z"},{"id":"m4","role":"assistant","text":"Recent reply","at":"2026-09-28T15:40:05Z"}],"nextBefore":"m3"}"#
    private let earlierPage = #"{"thread":"agent","messages":[{"id":"m1","role":"user","text":"Earlier question","at":"2026-09-27T15:40:00Z"},{"id":"m2","role":"assistant","text":"Earlier reply","at":"2026-09-27T15:40:05Z"}],"nextBefore":null}"#

    @MainActor
    func testLoadEarlierPagesPreservesRecentHistoryAndStaysExhaustedAfterRefresh() async throws {
        let store = ChatHistoryStore(thread: "agent", directory: directory)
        let conversation = ChatConversation(thread: .agent, client: makeClient(), store: store, nodeID: "mobile:fixture")
        stub(["/conversations/agent/messages": (200, newestPage)])
        await conversation.refresh()
        let recentIDs = conversation.messages.map(\.id)
        XCTAssertEqual(conversation.nextBefore, "m3")

        stub(["/conversations/agent/messages": (200, earlierPage)])
        await conversation.loadOlder()
        let query = URLComponents(url: try request(path: "/conversations/agent/messages").url!, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(query?.first(where: { $0.name == "before" })?.value, "m3")
        XCTAssertEqual(conversation.messages.map(\.serverID), ["m1", "m2", "m3", "m4"])
        XCTAssertEqual(Array(conversation.messages.suffix(2)).map(\.id), recentIDs)
        XCTAssertNil(conversation.nextBefore)
        XCTAssertFalse(conversation.isLoadingOlder)
        XCTAssertEqual(store.load(nodeID: "mobile:fixture").map(\.serverID), ["m1", "m2", "m3", "m4"])

        stub(["/conversations/agent/messages": (200, newestPage)])
        await conversation.refresh()
        XCTAssertEqual(conversation.messages.map(\.serverID), ["m1", "m2", "m3", "m4"])
        XCTAssertNil(conversation.nextBefore)
        let count = Self.requests.count
        await conversation.loadOlder()
        XCTAssertEqual(Self.requests.count, count)
    }

    @MainActor
    func testEarlierPageFailureKeepsHistoryAndCursorForRetry() async {
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:fixture")
        stub(["/conversations/agent/messages": (200, newestPage)])
        await conversation.refresh()
        let messages = conversation.messages
        stub(["/conversations/agent/messages": (503, #"{"error":"temporarily unavailable"}"#)])
        await conversation.loadOlder()
        XCTAssertEqual(conversation.messages, messages)
        XCTAssertEqual(conversation.nextBefore, "m3")
        XCTAssertNotNil(conversation.olderHistoryError)
        XCTAssertFalse(conversation.isLoadingOlder)

        stub(["/conversations/agent/messages": (200, earlierPage)])
        await conversation.loadOlder()
        XCTAssertNil(conversation.olderHistoryError)
        XCTAssertEqual(conversation.messages.count, 4)
    }

    @MainActor
    func testRelaunchFillsTheGapBetweenCachedHistoryAndTheLatestPage() async {
        let store = ChatHistoryStore(thread: "agent", directory: directory)
        store.save(nodeID: "mobile:fixture", entries: [
            SavedChatEntry(id: UUID(), serverID: "m1", role: "user", at: Date(timeIntervalSince1970: 1), text: "Earlier question")
        ])
        let conversation = ChatConversation(thread: .agent, client: makeClient(), store: store, nodeID: "mobile:fixture")
        stub(["/conversations/agent/messages": (200, newestPage)])
        await conversation.refresh()
        XCTAssertEqual(conversation.nextBefore, "m3")
        XCTAssertEqual(conversation.messages.map(\.serverID), ["m1", "m3", "m4"])
        let firstID = conversation.messages.first?.id
        stub(["/conversations/agent/messages": (200, earlierPage)])
        await conversation.loadOlder()
        XCTAssertEqual(conversation.messages.map(\.serverID), ["m1", "m2", "m3", "m4"])
        XCTAssertEqual(conversation.messages.first?.id, firstID)
    }

    @MainActor
    func testARefreshAfterManyNewMessagesReopensPagingToFillTheGap() async {
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:fixture")
        stub(["/conversations/agent/messages": (200, newestPage)])
        await conversation.refresh()
        stub(["/conversations/agent/messages": (200, earlierPage)])
        await conversation.loadOlder()
        XCTAssertNil(conversation.nextBefore)

        stub(["/conversations/agent/messages": (200, #"{"thread":"agent","messages":[{"id":"m8","role":"user","text":"Later question","at":"2026-09-30T15:40:00Z"}],"nextBefore":"m8"}"#)])
        await conversation.refresh()
        XCTAssertEqual(conversation.messages.map(\.serverID), ["m1", "m2", "m3", "m4", "m8"])
        XCTAssertEqual(conversation.nextBefore, "m8")
    }

    @MainActor
    func testHistoryFailuresAreDistinctFromAnEmptyConversationAndKeepSavedMessages() async {
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:fixture")
        stub(["/conversations/agent/messages": (200, newestPage)])
        await conversation.refresh()
        let messages = conversation.messages
        stub(["/conversations/agent/messages": (401, "{}")])
        await conversation.refresh()
        XCTAssertEqual(conversation.historyStatus, .needsPairing)
        XCTAssertEqual(conversation.messages, messages)
        XCTAssertFalse(conversation.isRefreshingHistory)

        stub(["/conversations/agent/messages": (503, "{}")])
        await conversation.refresh()
        XCTAssertEqual(conversation.historyStatus, .offline)
        XCTAssertEqual(conversation.messages, messages)
        XCTAssertFalse(conversation.isRefreshingHistory)
    }

    @MainActor
    func testChatSendsIntoTheAgentThreadAndPersists() async throws {
        stub(["/message": (200, replyStream), "/conversations/agent/messages": (404, "{}")])
        let store = ChatHistoryStore(thread: "agent", directory: directory)
        let conversation = ChatConversation(thread: .agent, client: makeClient(), store: store, nodeID: "mobile:abc")
        await conversation.send("  hello  ")

        let sent = try body(of: try request(path: "/message"))
        XCTAssertEqual(sent["text"] as? String, "hello")
        XCTAssertEqual(sent["thread"] as? String, "agent")
        XCTAssertNil(sent["from"])
        XCTAssertEqual(conversation.messages.map(\.text), ["hello", "Hi there"])
        // An older main: the phone's own copy stays, and the screen says why
        // the glasses can't see it.
        XCTAssertEqual(conversation.historyStatus, .needsUpdate)
        XCTAssertEqual(store.load(nodeID: "mobile:abc").map(\.text), ["hello", "Hi there"])

        // A relaunch reads the same conversation back.
        let relaunched = ChatConversation(thread: .agent, client: makeClient(), store: store, nodeID: "mobile:abc")
        XCTAssertEqual(relaunched.messages.map(\.id), conversation.messages.map(\.id))
    }

    @MainActor
    func testSupervisorChatAlsoKeepsItsLegacyConversationKey() async throws {
        stub(["/message": (200, replyStream), "/conversations/supervisor/messages": (404, "{}")])
        let conversation = ChatConversation(thread: .supervisor, client: makeClient(),
                                            store: ChatHistoryStore(thread: "supervisor", directory: directory), nodeID: "mobile:abc")
        await conversation.send("What's running?")
        let sent = try body(of: try request(path: "/message"))
        XCTAssertEqual(sent["thread"] as? String, "supervisor")
        XCTAssertEqual(sent["from"] as? String, "mobile-supervisor")
        XCTAssertEqual(sent["sessionId"] as? String, "mobile-supervisor")
    }

    @MainActor
    func testRefreshMergesTheSharedThreadAndSavesIt() async throws {
        stub(["/conversations/agent/messages": (200, """
        {"thread":"agent","messages":[
          {"id":"m1","role":"user","text":"From the glasses","at":"2026-09-28T15:40:00Z","sourceNodeId":"g2:1","sourceName":"Spencer's G2"},
          {"id":"m2","role":"assistant","text":"**Done.**","at":"2026-09-28T15:40:05Z","sourceNodeId":null,"sourceName":null}
        ],"nextBefore":null}
        """)])
        let store = ChatHistoryStore(thread: "agent", directory: directory)
        let conversation = ChatConversation(thread: .agent, client: makeClient(), store: store, nodeID: "mobile:abc")
        await conversation.refresh()
        XCTAssertEqual(conversation.historyStatus, .synced)
        XCTAssertEqual(conversation.messages.map(\.serverID), ["m1", "m2"])
        XCTAssertEqual(store.load(nodeID: "mobile:abc").map(\.serverID), ["m1", "m2"])
    }

    @MainActor
    func testAStreamThatEndsWithoutAReplySaysItStopped() async throws {
        stub(["/message": (200, "event: delta\ndata: {\"text\":\"Hal\",\"reset\":false}\n\n"),
              "/conversations/agent/messages": (404, "{}")])
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("hello")
        XCTAssertEqual(conversation.messages.last?.text, "Connection lost. This turn may still be running or may have finished. Check the conversation before sending again.")
        XCTAssertTrue(conversation.messages.last?.isFailed ?? false)
        let failed = try XCTUnwrap(conversation.messages.last)
        await conversation.retry(failed)
        XCTAssertEqual(Self.requests.filter { $0.url?.path == "/message" }.count, 1)
        let relaunched = ChatConversation(thread: .agent, client: makeClient(),
                                         store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await relaunched.retry(try XCTUnwrap(relaunched.messages.last))
        XCTAssertEqual(Self.requests.filter { $0.url?.path == "/message" }.count, 1)
    }

    // Turn recovery (mobile/PROTOCOL.md §3.1): main accepted the turn (its
    // `session` frame), then iOS cut the stream. The reply is found in
    // history by its turn id, and the message is never sent again.
    @MainActor
    func testAnAcceptedTurnWhoseStreamDropsIsFoundInHistoryWithoutResending() async throws {
        final class State: @unchecked Sendable { var turn = ""; var pages = 0 }
        let state = State()
        StubProtocol.handler = { [self] request in
            Self.requests.append(request)
            let ok = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if request.url?.path == "/message" {
                state.turn = (try? self.body(of: request)["requestId"] as? String) ?? ""
                return (ok, Data("event: session\ndata: {\"id\":\"devices:agent:main\",\"messageCount\":1}\n\n".utf8))
            }
            state.pages += 1
            let user = #"{"id":"m1","role":"user","text":"plan my day","at":"2026-11-20T10:00:00.000Z","requestId":"\#(state.turn)"}"#
            let reply = #"{"id":"m2","role":"assistant","text":"Planned.","at":"2026-11-20T10:00:05.000Z","requestId":"\#(state.turn)"}"#
            let page = state.pages == 1
                ? #"{"thread":"agent","messages":[\#(user)],"nextBefore":null,"inFlight":[{"requestId":"\#(state.turn)","stage":"model"}]}"#
                : #"{"thread":"agent","messages":[\#(user),\#(reply)],"nextBefore":null,"inFlight":[]}"#
            return (ok, Data(page.utf8))
        }
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("plan my day")
        XCTAssertTrue(state.turn.hasPrefix("ios-"), "each send names its turn")
        let waiting = try XCTUnwrap(conversation.messages.last)
        XCTAssertTrue(waiting.isStreaming && waiting.isDetached && !waiting.isFailed, "still working, not failed")
        XCTAssertEqual(waiting.activity, ChatHistoryCodec.stillWorking)
        await conversation.refresh()
        XCTAssertEqual(conversation.messages.map(\.text), ["plan my day", "Planned."])
        XCTAssertFalse(conversation.messages.contains(where: \.isDetached))
        XCTAssertEqual(Self.requests.filter { $0.url?.path == "/message" }.count, 1, "never resent")
        // The background poll found nothing left to recover and stops; none
        // of its requests may outlive this test's stub.
        conversation.pauseRecovery()
    }

    // Main never confirmed the send (the connection went first): offer it
    // again, and resend once when the app is next active, with the same
    // turn id so main replays or follows it rather than running it twice.
    @MainActor
    func testASendMainNeverConfirmedIsResentOnceWithTheSameTurnId() async throws {
        final class State: @unchecked Sendable { var turns: [String] = [] }
        let state = State()
        StubProtocol.handler = { [self] request in
            Self.requests.append(request)
            let ok = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if request.url?.path == "/message" {
                state.turns.append((try? self.body(of: request)["requestId"] as? String) ?? "")
                if state.turns.count == 1 { return (ok, Data()) }
                return (ok, Data("event: session\ndata: {\"id\":\"devices:agent:main\",\"messageCount\":1}\n\nevent: final\ndata: {\"reply\":\"Done.\"}\n\n".utf8))
            }
            if request.url?.path.hasSuffix("/turns") == true {
                // Main never took it: safe to send again with the same id.
                return (ok, Data(#"{"active":[],"turns":[{"requestId":"\#(state.turns.first ?? "")","state":"unknown"}]}"#.utf8))
            }
            return (ok, Data(#"{"thread":"agent","messages":[],"nextBefore":null,"inFlight":[]}"#.utf8))
        }
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("hello")
        let unconfirmed = try XCTUnwrap(conversation.messages.last)
        XCTAssertTrue(unconfirmed.isFailed && unconfirmed.retrySafe && unconfirmed.autoRetry)
        XCTAssertEqual(unconfirmed.text, ChatHistoryCodec.unconfirmedText)

        await conversation.resume()
        XCTAssertEqual(state.turns.count, 2)
        XCTAssertEqual(state.turns[0], state.turns[1], "the same turn, so main cannot run it twice")
        XCTAssertEqual(conversation.messages.last?.text, "Done.")
        await conversation.resume()
        XCTAssertEqual(state.turns.count, 2, "resent once, not on every return")
        conversation.pauseRecovery()
    }

    // Each tool call a turn makes shows up as it runs, and stays with the reply;
    // main's stored record then says whether each worked.
    @MainActor
    func testToolsAppearAsTheyRunAndHistorySaysHowEachWent() async throws {
        final class State: @unchecked Sendable { var turn = ""; var stored = false }
        let state = State()
        StubProtocol.handler = { [self] request in
            Self.requests.append(request)
            let ok = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if request.url?.path == "/message" {
                state.turn = (try? self.body(of: request)["requestId"] as? String) ?? ""
                state.stored = true
                let frames = [
                    "event: session\ndata: {\"id\":\"devices:agent:main\",\"messageCount\":1}\n\n",
                    "event: status\ndata: {\"stage\":\"tool\",\"tool\":\"fleet_status\"}\n\n",
                    "event: status\ndata: {\"stage\":\"tool\",\"tool\":\"fleet_status\"}\n\n",
                    "event: status\ndata: {\"stage\":\"tool\",\"tool\":\"web_search\"}\n\n",
                    "event: status\ndata: {\"stage\":\"model\"}\n\n",
                    "event: final\ndata: {\"reply\":\"All green.\"}\n\n"
                ]
                return (ok, Data(frames.joined().utf8))
            }
            guard state.stored else {
                return (ok, Data(#"{"thread":"agent","messages":[],"nextBefore":null,"inFlight":[]}"#.utf8))
            }
            let user = #"{"id":"m1","role":"user","text":"check the fleet","at":"2026-12-04T10:00:00.000Z","requestId":"\#(state.turn)"}"#
            let reply = #"{"id":"m2","role":"assistant","text":"All green.","at":"2026-12-04T10:00:05.000Z","requestId":"\#(state.turn)","tools":[{"name":"fleet_status","ok":true},{"name":"fleet_status","ok":true},{"name":"web_search","ok":false}]}"#
            return (ok, Data(#"{"thread":"agent","messages":[\#(user),\#(reply)],"nextBefore":null,"inFlight":[]}"#.utf8))
        }
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("check the fleet")
        let live = try XCTUnwrap(conversation.messages.last)
        XCTAssertEqual(live.text, "All green.")
        // (A refresh after the reply may already have brought main's record.)
        XCTAssertEqual(live.tools.map(\.name), ["fleet_status", "fleet_status", "web_search"],
                       "one step per call, in order, as the stream reported them (a repeat is another call)")
        await conversation.refresh()
        let stored = try XCTUnwrap(conversation.messages.last)
        XCTAssertEqual(stored.text, "All green.")
        XCTAssertEqual(stored.tools, [ChatToolStep(name: "fleet_status", ok: true), ChatToolStep(name: "fleet_status", ok: true),
                                      ChatToolStep(name: "web_search", ok: false)])
        conversation.pauseRecovery()
    }

    // The one automatic resend loses its acknowledgment too, and main only
    // takes it later: the line says "Not sent" meanwhile, is never resent a
    // second time, and still follows the turn once main reports it running.
    @MainActor
    func testAfterTheOneResendALateArrivalIsStillFollowed() async throws {
        final class State: @unchecked Sendable { var turns: [String] = []; var arrived = false }
        let state = State()
        StubProtocol.handler = { [self] request in
            Self.requests.append(request)
            let ok = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if request.url?.path == "/message" {
                state.turns.append((try? self.body(of: request)["requestId"] as? String) ?? "")
                return (ok, Data())   // never acknowledged
            }
            let turn = state.turns.first ?? ""
            if request.url?.path.hasSuffix("/turns") == true {
                return (ok, Data((state.arrived
                    ? #"{"active":[{"requestId":"\#(turn)","stage":"model"}],"turns":[{"requestId":"\#(turn)","state":"running"}]}"#
                    : #"{"active":[],"turns":[{"requestId":"\#(turn)","state":"unknown"}]}"#).utf8))
            }
            return (ok, Data(#"{"thread":"agent","messages":[],"nextBefore":null,"inFlight":[]}"#.utf8))
        }
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("hello")
        await conversation.resume()   // the one automatic resend, also unacknowledged
        XCTAssertEqual(state.turns.count, 2)
        let notSent = try XCTUnwrap(conversation.messages.last)
        XCTAssertTrue(notSent.isFailed && !notSent.autoRetry && notSent.receiptCheck, "Not sent, still checked")
        await conversation.resume()
        XCTAssertEqual(state.turns.count, 2, "never resent a second time")

        state.arrived = true
        await conversation.resume()
        let working = try XCTUnwrap(conversation.messages.last)
        XCTAssertTrue(working.isDetached && working.accepted && !working.isFailed, "main has it: followed, not \"Not sent\"")
        XCTAssertEqual(state.turns.count, 2)
        conversation.pauseRecovery()
    }

    // The 09:36 case: main stored and answered the message, but the stream
    // went before its `session` frame. The phone must not say "Not sent" or
    // resend; it finds the answer in main's history by the turn id.
    @MainActor
    func testALostAcknowledgmentAfterMainAcceptedShowsTheAnswerAndNeverResends() async throws {
        final class State: @unchecked Sendable { var turn = "" }
        let state = State()
        StubProtocol.handler = { [self] request in
            Self.requests.append(request)
            let ok = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if request.url?.path == "/message" {
                state.turn = (try? self.body(of: request)["requestId"] as? String) ?? ""
                return (ok, Data())   // stored by main; the acknowledgment never arrives
            }
            if request.url?.path.hasSuffix("/turns") == true {
                return (ok, Data(#"{"active":[],"turns":[{"requestId":"\#(state.turn)","state":"done"}]}"#.utf8))
            }
            let user = #"{"id":"m1","role":"user","text":"onboarding question","at":"2026-11-30T17:36:24.426Z","requestId":"\#(state.turn)"}"#
            let reply = #"{"id":"m2","role":"assistant","text":"Here is the onboarding answer.","at":"2026-11-30T17:37:44.787Z","requestId":"\#(state.turn)"}"#
            return (ok, Data(#"{"thread":"agent","messages":[\#(user),\#(reply)],"nextBefore":null,"inFlight":[]}"#.utf8))
        }
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("onboarding question")
        XCTAssertEqual(conversation.messages.map(\.text), ["onboarding question", "Here is the onboarding answer."])
        XCTAssertFalse(conversation.messages.contains { $0.isFailed || $0.deliveryUnknown }, "never shown as not sent")
        await conversation.resume()
        XCTAssertEqual(Self.requests.filter { $0.url?.path == "/message" }.count, 1, "never resent")
        conversation.pauseRecovery()
    }

    // Main answered, but by the time the phone reconnects the reply is past
    // the newest page: it pages back for it before the line goes.
    @MainActor
    func testAFinishedReplyPastTheNewestPageIsFetchedBeforeThePlaceholderGoes() async throws {
        final class State: @unchecked Sendable { var turn = "" }
        let state = State()
        StubProtocol.handler = { [self] request in
            Self.requests.append(request)
            let ok = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            let path = request.url?.path ?? ""
            if path == "/message" {
                state.turn = (try? self.body(of: request)["requestId"] as? String) ?? ""
                return (ok, Data())
            }
            if path.hasSuffix("/turns") {
                return (ok, Data(#"{"active":[],"turns":[{"requestId":"\#(state.turn)","state":"done"}]}"#.utf8))
            }
            if request.url?.query?.contains("before=") == true {
                let user = #"{"id":"m1","role":"user","text":"onboarding question","at":"2026-11-30T17:36:24.426Z","requestId":"\#(state.turn)"}"#
                let reply = #"{"id":"m2","role":"assistant","text":"Here is the onboarding answer.","at":"2026-11-30T17:37:44.787Z","requestId":"\#(state.turn)"}"#
                return (ok, Data(#"{"thread":"agent","messages":[\#(user),\#(reply)],"nextBefore":null}"#.utf8))
            }
            let later = #"{"id":"m90","role":"user","text":"something later from the Mac","at":"2099-01-01T00:00:00.000Z","requestId":"mac-1"}"#
            return (ok, Data(#"{"thread":"agent","messages":[\#(later)],"nextBefore":"m90","inFlight":[]}"#.utf8))
        }
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("onboarding question")
        XCTAssertTrue(conversation.messages.contains { $0.text == "Here is the onboarding answer." }, "the reply was fetched from older history")
        XCTAssertEqual(conversation.messages.filter { $0.text == "onboarding question" }.count, 1, "the question once, matched by its turn id")
        XCTAssertFalse(conversation.messages.contains { $0.deliveryUnknown || $0.isFailed })
        XCTAssertEqual(Self.requests.filter { $0.url?.path == "/message" }.count, 1, "never resent")
        conversation.pauseRecovery()
    }

    // Main cannot be reached after the stream went: delivery stays unknown
    // (not failed, nothing resent) until main can be asked; reconnecting
    // settles it from main's history.
    @MainActor
    func testUnknownDeliveryWaitsForMainAndSettlesOnReconnect() async throws {
        final class State: @unchecked Sendable { var turn = ""; var online = false }
        let state = State()
        StubProtocol.handler = { [self] request in
            Self.requests.append(request)
            let ok = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if request.url?.path == "/message" {
                state.turn = (try? self.body(of: request)["requestId"] as? String) ?? ""
                return (ok, Data())
            }
            guard state.online else { return (HTTPURLResponse(url: request.url!, statusCode: 502, httpVersion: nil, headerFields: nil)!, Data()) }
            if request.url?.path.hasSuffix("/turns") == true {
                return (ok, Data(#"{"active":[{"requestId":"\#(state.turn)","stage":"model"}],"turns":[{"requestId":"\#(state.turn)","state":"running"}]}"#.utf8))
            }
            let user = #"{"id":"m1","role":"user","text":"hello","at":"2026-11-30T17:36:24.426Z","requestId":"\#(state.turn)"}"#
            return (ok, Data(#"{"thread":"agent","messages":[\#(user)],"nextBefore":null,"inFlight":[{"requestId":"\#(state.turn)","stage":"model"}]}"#.utf8))
        }
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("hello")
        let waiting = try XCTUnwrap(conversation.messages.last)
        XCTAssertTrue(waiting.deliveryUnknown, "unknown, not failed, while main can't be asked")
        XCTAssertFalse(waiting.isFailed)
        XCTAssertEqual(waiting.text, ChatHistoryCodec.unknownDeliveryText)
        state.online = true
        await conversation.refresh()
        let settled = try XCTUnwrap(conversation.messages.last)
        XCTAssertTrue(settled.isDetached && settled.accepted, "main has it and is working: followed, not resent")
        XCTAssertFalse(settled.deliveryUnknown || settled.isFailed)
        XCTAssertEqual(Self.requests.filter { $0.url?.path == "/message" }.count, 1)
        conversation.pauseRecovery()
    }

    // Failure before main accepted it: Retry resends in place under the same
    // turn id; repeated taps send it once; the next message still works.
    @MainActor
    func testRetryAfterAFailedSendIsOneTapSafeOnRepeatedTapsAndTheNextMessageWorks() async throws {
        final class State: @unchecked Sendable { var turns: [String] = []; var failFirst = true }
        let state = State()
        StubProtocol.handler = { [self] request in
            Self.requests.append(request)
            let ok = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if request.url?.path == "/message" {
                state.turns.append((try? self.body(of: request)["requestId"] as? String) ?? "")
                if state.failFirst && state.turns.count <= 2 { return (ok, Data()) }   // never accepted
                return (ok, Data("event: session\ndata: {\"id\":\"devices:agent:main\",\"messageCount\":1}\n\nevent: final\ndata: {\"reply\":\"Done.\"}\n\n".utf8))
            }
            if request.url?.path.hasSuffix("/turns") == true {
                return (ok, Data(#"{"active":[],"turns":[{"requestId":"\#(state.turns.first ?? "")","state":"unknown"}]}"#.utf8))
            }
            return (ok, Data(#"{"thread":"agent","messages":[],"nextBefore":null,"inFlight":[]}"#.utf8))
        }
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("onboarding question")
        await conversation.resume()   // the one automatic resend (same id) also fails
        let failed = try XCTUnwrap(conversation.messages.last)
        XCTAssertTrue(failed.isFailed && failed.retrySafe, "Not sent, with Retry")
        XCTAssertEqual(state.turns.count, 2)
        XCTAssertEqual(conversation.messages.first?.text, "onboarding question", "the text stays in its bubble")

        state.failFirst = false
        async let first: Void = conversation.retry(failed)
        async let second: Void = conversation.retry(failed)
        _ = await (first, second)
        XCTAssertEqual(state.turns.count, 3, "two taps, one resend")
        XCTAssertEqual(Set(state.turns).count, 1, "every try carries the original turn id")
        XCTAssertEqual(conversation.messages.map(\.text), ["onboarding question", "Done."], "resent in place, not a new row")

        await conversation.send("next message")
        XCTAssertEqual(conversation.messages.suffix(2).map(\.text), ["next message", "Done."])
        XCTAssertNotEqual(state.turns.last, state.turns.first, "a new message is a new turn")
        conversation.pauseRecovery()
    }

    @MainActor
    func testFailureFrameDoesNotPermitBlindResend() async throws {
        stub(["/message": (200, "event: failure\ndata: {\"error\":\"Stopped\"}\n\n"),
              "/conversations/agent/messages": (404, "{}")])
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("hello")
        let failed = try XCTUnwrap(conversation.messages.last)
        XCTAssertTrue(failed.isFailed)
        XCTAssertFalse(failed.retrySafe)
        await conversation.retry(failed)
        XCTAssertEqual(Self.requests.filter { $0.url?.path == "/message" }.count, 1)
    }

    @MainActor
    func testDefiniteHostRejectionCanBeRetried() async throws {
        stub(["/message": (503, #"{"error":"agent-host-disabled"}"#),
              "/conversations/agent/messages": (404, "{}")])
        let conversation = ChatConversation(thread: .agent, client: makeClient(),
                                            store: ChatHistoryStore(thread: "agent", directory: directory), nodeID: "mobile:abc")
        await conversation.send("hello")
        let failed = try XCTUnwrap(conversation.messages.last)
        XCTAssertTrue(failed.isFailed)
        XCTAssertTrue(failed.retrySafe)
        stub(["/message": (200, replyStream), "/conversations/agent/messages": (404, "{}")])
        await conversation.retry(failed)
        XCTAssertEqual(Self.requests.filter { $0.url?.path == "/message" }.count, 2)
        XCTAssertEqual(conversation.messages.last?.text, "Hi there")
    }

    @MainActor
    func testForgetClearsTheCacheAndBlocksLateWrites() async throws {
        let store = ChatHistoryStore(thread: "agent", directory: directory)
        store.save(nodeID: "mobile:abc", entries: [SavedChatEntry(id: UUID(), role: "user", at: Date(), text: "old")])
        let conversation = ChatConversation(thread: .agent, client: makeClient(), store: store, nodeID: "mobile:abc")
        XCTAssertEqual(conversation.messages.count, 1)
        conversation.forget()
        conversation.persist()
        XCTAssertTrue(conversation.messages.isEmpty)
        XCTAssertEqual(store.load(nodeID: "mobile:abc"), [])
    }
}
