import XCTest
@testable import OpenAGI

// mobile/PROTOCOL.md §3.1 "Recovering a turn": a reply whose stream iOS cut
// (backgrounded, locked, network drop) is found again in history by its turn
// id, never resent; a send main never confirmed is offered again (same id).
final class ChatTurnRecoveryTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 2_000_000)

    private func detached(_ id: String, at offset: TimeInterval = -10) -> [ChatMessage] {
        var user = ChatMessage(role: .user, text: "plan my day", timestamp: now.addingTimeInterval(offset))
        user.requestID = id
        var reply = ChatMessage(role: .assistant, text: "", isStreaming: true, timestamp: now.addingTimeInterval(offset))
        reply.requestID = id
        reply.accepted = true
        reply.isDetached = true
        return [user, reply]
    }

    private func page(_ messages: [ConversationMessage], inFlight: [String]? = []) -> ConversationPage {
        ConversationPage(thread: "agent", messages: messages, nextBefore: nil,
                         inFlight: inFlight.map { $0.map { InFlightTurn(requestId: $0, stage: "model") } })
    }

    private func line(_ id: String, _ role: ConversationMessage.Role, _ text: String, turn: String?, status: String? = nil) -> ConversationMessage {
        ConversationMessage(id: id, role: role, text: text, at: now, requestId: turn, status: status)
    }

    // A send whose acknowledgment was lost: delivery unknown, never failed.
    private func unknown(_ id: String, at offset: TimeInterval = -10) -> [ChatMessage] {
        var user = ChatMessage(role: .user, text: "onboarding question", timestamp: now.addingTimeInterval(offset))
        user.requestID = id
        var reply = ChatMessage(role: .assistant, text: ChatHistoryCodec.unknownDeliveryText, timestamp: now.addingTimeInterval(offset))
        reply.requestID = id
        reply.deliveryUnknown = true
        return [user, reply]
    }

    private func older(_ id: String) -> ConversationMessage {
        ConversationMessage(id: id, role: .assistant, text: "earlier", at: now.addingTimeInterval(-3600), requestId: nil)
    }

    func testALostAcknowledgmentAfterMainAnsweredShowsTheAnswerAndResendsNothing() {
        let server = page([older("m0"), line("m1", .user, "onboarding question", turn: "ios-1"),
                           line("m2", .assistant, "Here is the onboarding answer.", turn: "ios-1")])
        let result = ChatTurnRecovery.resolve(unknown("ios-1"), page: server, now: now)
        XCTAssertEqual(result.map(\.role), [.user], "the placeholder goes; main's stored reply shows instead")
        XCTAssertFalse(result.contains { $0.isFailed || $0.autoRetry }, "nothing is resent")
    }

    func testALostAcknowledgmentWhileMainIsStillWorkingFollowsTheTurn() {
        let server = page([older("m0"), line("m1", .user, "onboarding question", turn: "ios-1")], inFlight: ["ios-1"])
        let reply = try! XCTUnwrap(ChatTurnRecovery.resolve(unknown("ios-1"), page: server, now: now).last)
        XCTAssertTrue(reply.accepted && reply.isDetached && reply.isStreaming)
        XCTAssertFalse(reply.isFailed || reply.deliveryUnknown || reply.autoRetry)
        XCTAssertEqual(reply.activity, ChatHistoryCodec.stillWorking)
    }

    func testASendMainNeverGotIsNotSentAndResentOnceUnderTheSameID() {
        // The page reaches back past the send and has no line with its id.
        let server = page([older("m0")])
        let reply = try! XCTUnwrap(ChatTurnRecovery.resolve(unknown("ios-1"), page: server, now: now).last)
        XCTAssertTrue(reply.isFailed && reply.retrySafe && reply.autoRetry)
        XCTAssertFalse(reply.newRequestOnRetry, "the resend keeps its turn id: main runs it at most once")
        XCTAssertEqual(reply.text, ChatHistoryCodec.unconfirmedText)
    }

    func testAPageThatDoesNotReachTheSendNeverConcludesItWasLost() {
        // Only newer lines on the page, and more history behind it.
        let newer = ConversationMessage(id: "m9", role: .assistant, text: "later", at: now, requestId: nil)
        let server = ConversationPage(thread: "agent", messages: [newer], nextBefore: "m9", inFlight: [])
        let local = unknown("ios-1", at: -10)
        XCTAssertEqual(ChatTurnRecovery.resolve(local, page: server, now: now), local, "still unknown, not failed")
        // An older main that cannot list running turns cannot say either.
        XCTAssertEqual(ChatTurnRecovery.resolve(local, page: page([older("m0")], inFlight: nil), now: now), local)
    }

    func testASendMarkedNotSentThatArrivesLateIsReconciledToo() {
        var local = unknown("ios-1")
        local[1].deliveryUnknown = false
        local[1].isFailed = true
        local[1].autoRetry = true
        let server = page([older("m0"), line("m1", .user, "onboarding question", turn: "ios-1"),
                           line("m2", .assistant, "Answered after all.", turn: "ios-1")])
        XCTAssertEqual(ChatTurnRecovery.resolve(local, page: server, now: now).map(\.role), [.user])
    }

    func testUnknownDeliverySurvivesARelaunchUnchangedAndUnfailed() {
        var streaming = ChatMessage(role: .assistant, text: "", isStreaming: true, timestamp: now)
        streaming.requestID = "ios-1"
        let fromStream = ChatHistoryCodec.message(ChatHistoryCodec.saved(streaming))
        XCTAssertTrue(fromStream.deliveryUnknown)
        XCTAssertFalse(fromStream.isFailed || fromStream.isStreaming)
        XCTAssertEqual(fromStream.requestID, "ios-1")
        let restored = ChatHistoryCodec.message(ChatHistoryCodec.saved(unknown("ios-1")[1]))
        XCTAssertTrue(restored.deliveryUnknown && restored.retrySafe)
        XCTAssertEqual(restored.text, ChatHistoryCodec.unknownDeliveryText)
    }

    func testTheHistoryMergeKeepsAnUnknownDeliveryTurnAndItsQuestion() {
        // Another device posted after this send; the page spans the send.
        let local = unknown("ios-1", at: -10)
        let other = ConversationMessage(id: "m9", role: .user, text: "from the Mac", at: now.addingTimeInterval(-5), requestId: "mac-1")
        let merged = ChatHistoryMerge.merge(local: local, server: [older("m0"), other])
        XCTAssertTrue(merged.contains { $0.deliveryUnknown && $0.requestID == "ios-1" }, "the placeholder survives the merge")
        XCTAssertTrue(merged.contains { $0.role == .user && $0.text == "onboarding question" }, "and so does the question")
        // Once main's reply to that turn is on the page, the placeholder goes.
        let answered = ChatHistoryMerge.merge(local: local, server: [older("m0"),
            line("m1", .user, "onboarding question", turn: "ios-1"), line("m2", .assistant, "Answer.", turn: "ios-1")])
        XCTAssertFalse(answered.contains { $0.deliveryUnknown })
    }

    func testATurnThatLeftTheHubQueueWithoutRunningSaysSo() {
        let removed = TurnStates(turns: [.init(requestId: "ios-1", state: "failed", code: "removed")])
        let reply = try! XCTUnwrap(ChatTurnRecovery.apply(removed, to: unknown("ios-1")).last)
        XCTAssertTrue(reply.isFailed)
        XCTAssertEqual(reply.text, ChatTurnRecovery.queueEndText("removed"))
        XCTAssertTrue(reply.newRequestOnRetry, "a retry is a new turn")
        XCTAssertFalse(reply.autoRetry, "and only by the owner")
        // A failure main stored, or a reply: the line stays until that record
        // is on the phone (the conversation fetches it), never dropped blind.
        let waiting = unknown("ios-1")
        let stored = TurnStates(turns: [.init(requestId: "ios-1", state: "failed", code: "provider_error")])
        XCTAssertEqual(ChatTurnRecovery.apply(stored, to: waiting), waiting)
        let done = TurnStates(turns: [.init(requestId: "ios-1", state: "done")])
        XCTAssertEqual(ChatTurnRecovery.apply(done, to: waiting), waiting)
    }

    func testAnInterruptedTurnIsNeverResentAutomatically() {
        var local = unknown("ios-1")
        local[1].deliveryUnknown = false
        local[1].isFailed = true
        local[1].autoRetry = true   // had been marked never received
        let interrupted = TurnStates(turns: [.init(requestId: "ios-1", state: "interrupted")])
        let reply = try! XCTUnwrap(ChatTurnRecovery.apply(interrupted, to: local).last)
        XCTAssertTrue(reply.isFailed && reply.newRequestOnRetry)
        XCTAssertFalse(reply.autoRetry, "a new id needs the owner's Retry")
        // Never received, nothing running: the one automatic resend (same id).
        let unknownState = TurnStates(active: [], turns: [.init(requestId: "ios-1", state: "unknown")])
        let notSent = try! XCTUnwrap(ChatTurnRecovery.apply(unknownState, to: unknown("ios-1")).last)
        XCTAssertTrue(notSent.isFailed && notSent.autoRetry && !notSent.newRequestOnRetry)
        // Something still running in the thread: wait, don't resend yet.
        let busy = TurnStates(active: [InFlightTurn(requestId: "ios-other")], turns: [.init(requestId: "ios-1", state: "unknown")])
        XCTAssertTrue(try! XCTUnwrap(ChatTurnRecovery.apply(busy, to: unknown("ios-1")).last).deliveryUnknown)
    }

    func testAfterItsOneResendANotSentTurnIsStillCheckedAndALateArrivalShowsAsWorking() {
        let never = TurnStates(active: [], turns: [.init(requestId: "ios-1", state: "unknown")])
        // Main has no trace of it: "Not sent", its one resend (same id) due.
        let first = try! XCTUnwrap(ChatTurnRecovery.apply(never, to: unknown("ios-1")).last)
        XCTAssertTrue(first.isFailed && first.autoRetry && first.receiptCheck)
        // That resend's acknowledgment was lost too (what retry and a lost
        // connection leave: the same id, still checked, delivery unknown).
        var resent = unknown("ios-1")
        resent[1].receiptCheck = true
        let after = try! XCTUnwrap(ChatTurnRecovery.apply(never, to: resent).last)
        XCTAssertEqual(after.text, ChatHistoryCodec.unconfirmedText)
        XCTAssertFalse(after.autoRetry, "never resent a second time on its own")
        XCTAssertTrue(after.awaitsReceipt && ChatTurnRecovery.checksReceipt(after, now: now), "still asked about")
        // Across a relaunch too: no new resend, still checked.
        let restored = ChatHistoryCodec.message(ChatHistoryCodec.saved(after))
        XCTAssertTrue(restored.isFailed && restored.receiptCheck && !restored.autoRetry)
        XCTAssertTrue(ChatHistoryCodec.message(ChatHistoryCodec.saved(resent[1])).receiptCheck)
        // The delayed send arrives and runs: shown as working, from either answer.
        let running = TurnStates(turns: [.init(requestId: "ios-1", state: "running")])
        let working = try! XCTUnwrap(ChatTurnRecovery.apply(running, to: [resent[0], after]).last)
        XCTAssertTrue(working.isDetached && working.isStreaming && !working.isFailed && !working.receiptCheck)
        let fromHistory = try! XCTUnwrap(ChatTurnRecovery.resolve([resent[0], after], page: page([older("m0")], inFlight: ["ios-1"]), now: now).last)
        XCTAssertTrue(fromHistory.isDetached && !fromHistory.isFailed)
        // Checked only while a send could plausibly still turn up.
        XCTAssertFalse(ChatTurnRecovery.checksReceipt(after, now: now.addingTimeInterval(ChatTurnRecovery.staleAfter + 1)))
    }

    func testAStopFromAnotherDeviceNeverClaimsNothingRan() {
        let stopped = TurnStates(turns: [.init(requestId: "ios-1", state: "failed", code: "stopped")])
        let reply = try! XCTUnwrap(ChatTurnRecovery.apply(stopped, to: unknown("ios-1")).last)
        XCTAssertTrue(reply.isFailed && reply.newRequestOnRetry && !reply.autoRetry)
        XCTAssertEqual(reply.text, ChatTurnRecovery.stoppedElsewhereText)
        XCTAssertFalse(reply.text.hasPrefix("Not sent"), "it may have stopped while running")
        XCTAssertNil(ChatTurnRecovery.queueEndText("stopped"), "so its stored record is fetched")
        // Main stored the stop (it was running): that record replaces the line.
        let merged = ChatHistoryMerge.merge(local: [unknown("ios-1")[0], reply], server: [older("m0"),
            line("m1", .user, "onboarding question", turn: "ios-1"),
            line("m2", .assistant, "Stopped. Nothing was undone.", turn: "ios-1", status: "failed")])
        XCTAssertFalse(merged.contains { $0.serverID == nil && $0.role == .assistant })
    }

    func testAStillRunningTurnKeepsWorking() {
        let local = detached("ios-1")
        let result = ChatTurnRecovery.resolve(local, page: page([line("m1", .user, "plan my day", turn: "ios-1")], inFlight: ["ios-1"]), now: now)
        XCTAssertEqual(result, local)
    }

    func testTheStoredReplyReplacesTheWorkingLine() {
        let merged = detached("ios-1")
        let server = page([line("m1", .user, "plan my day", turn: "ios-1"), line("m2", .assistant, "Here's your day.", turn: "ios-1")])
        let result = ChatTurnRecovery.resolve(merged, page: server, now: now)
        XCTAssertEqual(result.map(\.role), [.user], "the placeholder goes; the merge already holds main's reply")
    }

    func testATurnMainLostOffersARetryAsANewTurn() {
        let server = page([line("m1", .user, "plan my day", turn: "ios-1")])
        let result = ChatTurnRecovery.resolve(detached("ios-1"), page: server, now: now)
        let reply = try! XCTUnwrap(result.last)
        XCTAssertTrue(reply.isFailed && reply.retrySafe && reply.newRequestOnRetry)
        XCTAssertFalse(reply.isStreaming || reply.isDetached)
        XCTAssertEqual(reply.text, ChatTurnRecovery.interruptedText)
    }

    func testAnOlderMainThatCannotListRunningTurnsIsWaitedOnUntilStale() {
        let server = page([line("m1", .user, "plan my day", turn: nil)], inFlight: nil)
        let waiting = detached("ios-1")
        XCTAssertEqual(ChatTurnRecovery.resolve(waiting, page: server, now: now), waiting)
        let stale = ChatTurnRecovery.resolve(detached("ios-1", at: -(ChatTurnRecovery.staleAfter + 1)), page: server, now: now)
        XCTAssertTrue(try XCTUnwrap(stale.last).isFailed)
        XCTAssertFalse(try XCTUnwrap(stale.last).newRequestOnRetry, "a stale turn may still be running: retry follows it")
    }

    func testAcceptedRepliesSurviveARelaunchAsRecoveringNotStopped() {
        var reply = ChatMessage(role: .assistant, text: "partial", isStreaming: true)
        reply.requestID = "ios-2"
        reply.accepted = true
        let saved = ChatHistoryCodec.saved(reply)
        XCTAssertEqual(saved.detached, true)
        XCTAssertFalse(saved.failed)
        let restored = ChatHistoryCodec.message(saved)
        XCTAssertTrue(restored.isStreaming && restored.isDetached && restored.accepted)
        XCTAssertEqual(restored.requestID, "ios-2")
        XCTAssertEqual(restored.activity, ChatHistoryCodec.stillWorking)
    }

    func testAnUnconfirmedSendSurvivesARelaunchAsUnknownDeliveryNotFailed() {
        var reply = ChatMessage(role: .assistant, text: "", isStreaming: true)
        reply.requestID = "ios-3"
        let restored = ChatHistoryCodec.message(ChatHistoryCodec.saved(reply))
        XCTAssertTrue(restored.deliveryUnknown && restored.retrySafe, "checked against main before any resend")
        XCTAssertFalse(restored.isFailed || restored.autoRetry)
        XCTAssertEqual(restored.requestID, "ios-3")
        XCTAssertEqual(restored.text, ChatHistoryCodec.unknownDeliveryText)
    }

    func testARepliesWithoutATurnIdStillStopWhenTheAppCloses() {
        let reply = ChatMessage(role: .assistant, text: "partial", isStreaming: true)
        let restored = ChatHistoryCodec.message(ChatHistoryCodec.saved(reply))
        XCTAssertEqual(restored.text, ChatHistoryCodec.stoppedText)
        XCTAssertFalse(restored.retrySafe)
    }

    func testHistoryDecodesTurnIdsFailuresAndRunningTurns() throws {
        let json = #"""
        {"thread":"agent","nextBefore":null,
         "messages":[{"id":"m1","role":"user","text":"hi","at":"2026-11-20T10:00:00.000Z","requestId":"ios-4"},
                     {"id":"m2","role":"assistant","text":"I couldn't…","at":"2026-11-20T10:00:01.000Z","requestId":"ios-4","status":"failed"}],
         "inFlight":[{"requestId":"ios-5","stage":"model","startedAt":"2026-11-20T10:00:02.000Z"}]}
        """#
        let decoded = try ProtocolDecoder.json.decode(ConversationPage.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.messages.map(\.requestId), ["ios-4", "ios-4"])
        XCTAssertEqual(decoded.messages.last?.status, "failed")
        XCTAssertEqual(decoded.inFlight?.map(\.requestId), ["ios-5"])
        let older = try ProtocolDecoder.json.decode(ConversationPage.self, from: Data(#"{"messages":[],"nextBefore":null}"#.utf8))
        XCTAssertNil(older.inFlight, "an older main cannot say what is running")
    }

    func testMergeTiesALocalLineToMainsCopyByTurnId() {
        var user = ChatMessage(role: .user, text: "plan my day ", timestamp: now)
        user.requestID = "ios-6"
        let merged = ChatHistoryMerge.merge(local: [user], server: [line("m1", .user, "Plan my day, please", turn: "ios-6")])
        XCTAssertEqual(merged.count, 1)
        XCTAssertEqual(merged.first?.id, user.id, "the same line, not a duplicate")
        XCTAssertEqual(merged.first?.serverID, "m1")
    }
}
