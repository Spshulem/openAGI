import XCTest
@testable import SupervisorChannelsKit

// The phone and Watch share these: the action and its idempotency key, the
// confirmation text, the outbox that never claims "sent" before the hub does,
// and the Watch <-> phone messages.
final class SupervisorDeviceActionTests: XCTestCase {
    private let card = SupervisorWatchCard(
        id: "fq_merge", revision: "0123456789abcdef", headline: "Merge PR #12?", project: "fixture",
        prRef: "fixture/repo#12", headSha: "abc1234def", recommendation: "Merge: CI is green", recipient: "docs session",
        choices: [.init(label: "Merge", op: "merge", value: "merge", recommended: true), .init(label: "Hold", op: "defer", value: "hold")])

    private let itemsCard = SupervisorWatchCard(
        id: "fq_items", revision: "fedcba9876543210", headline: "Two questions",
        items: [.init(itemId: "q1", question: "Use staging?", choices: ["Yes", "No"], status: "delivered"),
                .init(itemId: "q2", question: "Ship today?", choices: ["Yes", "No"])])

    func testACardActionCarriesItsKeyAndWhatTheOwnerSaw() throws {
        let action = card.action(for: card.choices[0], origin: .watch)
        XCTAssertTrue(action.id.hasPrefix("watch-act-"))
        XCTAssertNotNil(action.id.range(of: #"^[A-Za-z0-9_.:-]{8,160}$"#, options: .regularExpression), "the hub's key format")
        let body = try XCTUnwrap(action.cardActBody())
        XCTAssertEqual(body["idempotencyKey"] as? String, action.id)
        XCTAssertEqual(body["op"] as? String, "merge")
        XCTAssertEqual(body["value"] as? String, "merge")
        let expected = try XCTUnwrap(body["expected"] as? [String: Any])
        XCTAssertEqual(expected["revision"] as? String, "0123456789abcdef")
        XCTAssertEqual(expected["headSha"] as? String, "abc1234def")
    }

    func testAnItemAnswerNamesOnlyThatQuestionAndNeverApprovesAll() throws {
        XCTAssertTrue(itemsCard.hasItems)
        XCTAssertEqual(itemsCard.items.filter(\.isOpen).map(\.itemId), ["q2"])
        let action = itemsCard.action(answering: itemsCard.items[1], with: "No", origin: .watch)
        let body = try XCTUnwrap(action.cardActBody())
        XCTAssertEqual(body["op"] as? String, "answer_items")
        XCTAssertEqual((body["items"] as? [[String: String]])?.map { $0["itemId"] }, ["q2"])
        XCTAssertEqual((body["expected"] as? [String: Any])?["itemIds"] as? [String], ["q2"])
    }

    func testTheConfirmationNamesTheExactActionAndTarget() {
        let text = SupervisorActionConfirmation.text(for: card.action(for: card.choices[0], origin: .watch))
        XCTAssertEqual(text.title, "Merge?")
        XCTAssertTrue(text.lines.contains("Decision: Merge PR #12?"))
        XCTAssertTrue(text.lines.contains("Pull request: fixture/repo#12 at abc1234"))
        XCTAssertTrue(text.lines.contains("Goes to: docs session"))
        XCTAssertEqual(text.confirmLabel, "Merge")
        let chat = SupervisorDeviceAction(kind: .chat(text: "What does that unblock?"), target: .init(headline: "Supervisor chat"),
                                          label: "Send", origin: .watch)
        let chatText = SupervisorActionConfirmation.text(for: chat)
        XCTAssertEqual(chatText.title, "Send to Supervisor?")
        XCTAssertEqual(chatText.confirmLabel, "Send")
        XCTAssertNil(chat.cardActBody())
    }

    func testHubAnswersMapToTruthfulStates() {
        XCTAssertEqual(SupervisorActionResult.state(httpStatus: 200, body: ["result": ["ok": true, "delivery": ["status": "sent"]]]), .delivered("Sent."))
        XCTAssertEqual(SupervisorActionResult.state(httpStatus: 200, body: ["result": ["delivery": ["status": "queued", "permissionRequired": true]]]),
                       .held("Held: waiting on a permission prompt in the agent's chat. It goes out by itself once that is answered."))
        if case .accepted = SupervisorActionResult.state(httpStatus: 200, body: ["result": ["outcome": "queued", "delivery": ["status": "queued"]]]) {} else { XCTFail("queued is accepted, not delivered") }
        if case .unconfirmed = SupervisorActionResult.state(httpStatus: 200, body: ["result": ["outcome": "ambiguous"]]) {} else { XCTFail("ambiguous stays unconfirmed") }
        if case .unconfirmed = SupervisorActionResult.state(httpStatus: 200, body: ["duplicate": true, "result": ["ok": false, "status": "unconfirmed", "outcome": "ambiguous",
            "detail": "This was sent, but OpenAGI restarted before it answered."]]) {} else { XCTFail("a send cut off by a hub restart is unconfirmed, not failed") }
        XCTAssertEqual(SupervisorActionResult.state(httpStatus: 200, body: ["result": ["ok": false, "status": "blocked", "detail": "Agent is gone"]]),
                       .failed("Agent is gone", retryable: false))
        XCTAssertEqual(SupervisorActionResult.state(httpStatus: 409, body: ["code": "stale", "reason": "superseded", "error": "This decision changed since it was shown. Nothing was sent; review the current one."]),
                       .notSent(reason: "superseded", detail: "This decision changed since it was shown. Nothing was sent; review the current one."))
        if case .notSent(let reason, _) = SupervisorActionResult.state(httpStatus: 404, body: nil) { XCTAssertEqual(reason, "resolved") } else { XCTFail() }
        XCTAssertEqual(SupervisorActionResult.state(httpStatus: 503, body: ["error": "Supervisor isn't running"]), .failed("Supervisor isn't running", retryable: true))
        XCTAssertEqual(SupervisorActionResult.transportFailure(""), .failed("no connection to OpenAGI", retryable: true))
    }

    func testTheOutboxNeverSaysSentBeforeTheHubDoes() {
        var outbox = SupervisorActionOutbox()
        let action = card.action(for: card.choices[0], origin: .watch)
        XCTAssertTrue(outbox.enqueue(action))
        XCTAssertFalse(outbox.enqueue(action), "a double tap is one entry")
        XCTAssertEqual(outbox.entry(action.id)?.state, .queued)
        XCTAssertEqual(outbox.entry(action.id)?.state.statusText, "Queued on this device. Not sent yet.")
        XCTAssertEqual(outbox.pending(forCard: "fq_merge").count, 1)

        outbox.markSending(action.id)
        outbox.apply(action.id, state: SupervisorActionResult.transportFailure("offline"))
        XCTAssertEqual(outbox.nextToSend()?.id, action.id, "offline: retried later with the same key")
        outbox.markSending(action.id)
        outbox.apply(action.id, state: .delivered("Sent."))
        XCTAssertNil(outbox.nextToSend())
        XCTAssertTrue(outbox.pending(forCard: "fq_merge").isEmpty)
        // A late, duplicate report of the earlier failure cannot undo "sent".
        outbox.apply(action.id, state: .failed("offline", retryable: true))
        XCTAssertEqual(outbox.entry(action.id)?.state, .delivered("Sent."))
    }

    func testAnInterruptedSendIsRetriedWithTheSameKeyAndRetriesStop() {
        var outbox = SupervisorActionOutbox()
        let action = card.action(for: card.choices[1], origin: .phone)
        outbox.enqueue(action)
        outbox.markSending(action.id)
        let restored = SupervisorActionOutbox.decode(outbox.encoded())
        var relaunched = restored
        relaunched.recoverInterrupted()
        XCTAssertEqual(relaunched.nextToSend()?.action.id, action.id)
        for _ in 0..<SupervisorActionOutbox.attemptsMax {
            relaunched.markSending(action.id)
            relaunched.apply(action.id, state: .failed("timeout", retryable: true))
        }
        XCTAssertNil(relaunched.nextToSend(), "stops retrying by itself; the owner can retry")
        relaunched.retry(action.id)
        XCTAssertEqual(relaunched.nextToSend()?.action.id, action.id)
    }

    func testAStaleDecisionIsSettledAsNotSent() {
        var outbox = SupervisorActionOutbox()
        let action = card.action(for: card.choices[0], origin: .watch)
        outbox.enqueue(action)
        outbox.apply(action.id, state: .notSent(reason: "resolved", detail: "Already answered or resolved. Nothing was sent."))
        XCTAssertNil(outbox.nextToSend())
        XCTAssertFalse(outbox.entry(action.id)!.state.hubHasIt)
    }

    func testRepliesThatProveNothingAreNeverSent() {
        // No result envelope: unconfirmed, never "Sent."
        for body: [String: Any]? in [nil, [:], ["ok": true]] {
            guard case .unconfirmed = SupervisorActionResult.state(httpStatus: 200, body: body) else {
                return XCTFail("a reply without a result must be unconfirmed: \(String(describing: body))")
            }
        }
        // A merge the hub could not confirm (or saw at another head) may have
        // happened: unconfirmed, not refused.
        let unconfirmedMerge = SupervisorActionResult.state(httpStatus: 200, body: ["result": [
            "ok": false, "kind": "merge", "status": "halted", "reason": "merge_unconfirmed", "haltClass": "unknown",
            "detail": "fixture/repo#12 may have merged: check it on GitHub before trying again."]])
        guard case .unconfirmed = unconfirmedMerge else { return XCTFail("\(unconfirmedMerge)") }
        // A per-question answer cut off after delivery may have started:
        // unconfirmed, never "Not sent" with a Try again.
        let cutOff = SupervisorActionResult.state(httpStatus: 200, body: ["result": [
            "ok": false, "kind": "answer_items",
            "delivery": ["status": "blocked", "unconfirmed": true, "detail": "The send was interrupted after it may have started."]]])
        guard case .unconfirmed = cutOff else { return XCTFail("\(cutOff)") }
        // The hub threw partway through an action: it may or may not have
        // taken effect.
        let threw = SupervisorActionResult.state(httpStatus: 200, body: ["result": [
            "ok": false, "kind": "error", "status": "blocked",
            "detail": "Supervisor error while acting on this card (Error). It may or may not have taken effect; check before trying again."]])
        guard case .unconfirmed = threw else { return XCTFail("\(threw)") }
        // A policy halt is a refusal (nothing merged).
        let blocked = SupervisorActionResult.state(httpStatus: 200, body: ["result": [
            "ok": false, "kind": "merge", "status": "halted", "reason": "blocked", "haltClass": "policy", "detail": "Not merged: blocked."]])
        XCTAssertEqual(blocked, .failed("Not merged: blocked.", retryable: false))
        // The hub could not queue the message behind a permission prompt:
        // a failure, not "held".
        let notQueued = SupervisorActionResult.state(httpStatus: 200, body: ["result": [
            "ok": false, "delivery": ["status": "blocked", "permissionRequired": true, "detail": "the queue is full"]]])
        XCTAssertEqual(notQueued, .failed("the queue is full", retryable: false))
    }

    func testANotificationAnswerNamesItsExactChoice() {
        let cased = SupervisorWatchCard(id: "fq_branch", headline: "Which branch?", recipient: "Supervisor", choices: [
            .init(label: "delete Feature", op: "answer", value: "delete Feature"),
            .init(label: "delete feature", op: "answer", value: "delete feature"),
            .init(label: "Keep", op: "answer", value: "Keep")])
        XCTAssertEqual(cased.choice(forAnswer: "delete feature")?.value, "delete feature")
        XCTAssertEqual(cased.choice(forAnswer: "delete Feature")?.value, "delete Feature")
        XCTAssertNil(cased.choice(forAnswer: "DELETE FEATURE"), "ambiguous ignoring case: none, never a guess")
        XCTAssertEqual(cased.choice(forAnswer: "keep")?.value, "Keep", "case is ignored only when one choice matches")
    }

    func testTryingAgainAfterARefusalIsAFreshAttempt() {
        var outbox = SupervisorActionOutbox()
        let action = card.action(for: card.choices[0], origin: .watch)
        outbox.enqueue(action)
        outbox.markSending(action.id)
        outbox.apply(action.id, state: .failed("Not merged: GitHub has not decided yet.", retryable: false))
        outbox.retry(action.id)
        XCTAssertEqual(outbox.entry(action.id)?.keyRound, 1, "the hub keeps its refusal under the old key")
        XCTAssertEqual(action.cardActBody(keyRound: 1)?["idempotencyKey"] as? String, "\(action.id).r1")
        XCTAssertEqual(action.cardActBody()?["idempotencyKey"] as? String, action.id)
        // After transport failures it may have gone through: same key.
        var lost = SupervisorActionOutbox()
        lost.enqueue(action)
        for _ in 0..<SupervisorActionOutbox.attemptsMax {
            lost.markSending(action.id)
            lost.apply(action.id, state: .failed("no connection to OpenAGI", retryable: true))
        }
        lost.retry(action.id)
        XCTAssertNil(lost.entry(action.id)?.keyRound)
    }

    func testEachAnswerIsConfirmedWithItsQuestion() {
        let staging = itemsCard.action(answering: itemsCard.items[0], with: "Yes", origin: .watch)
        let other = itemsCard.action(answering: itemsCard.items[1], with: "Yes", origin: .watch)
        let a = SupervisorActionConfirmation.text(for: staging)
        let b = SupervisorActionConfirmation.text(for: other)
        XCTAssertTrue(a.lines.contains("Question: \(itemsCard.items[0].question)"), "\(a.lines)")
        XCTAssertNotEqual(a, b, "two questions answered the same way read differently")
        let items = staging.cardActBody()?["items"] as? [[String: String]]
        XCTAssertEqual(items?.first?.keys.sorted(), ["answer", "itemId"], "the wording is not sent")
    }

    func testAQueuedChatMessageRemovedElsewhereNeverReadsAsSent() {
        guard case .accepted = SupervisorActionResult.queued(duplicate: false, outcome: nil) else { return XCTFail() }
        guard case .accepted = SupervisorActionResult.queued(duplicate: true, outcome: nil) else { return XCTFail("still queued: accepted") }
        guard case .delivered = SupervisorActionResult.queued(duplicate: true, outcome: "complete") else { return XCTFail() }
        for outcome in ["removed", "not_run"] {
            let state = SupervisorActionResult.queued(duplicate: true, outcome: outcome)
            guard case let .notSent(reason, _) = state else { return XCTFail("\(outcome): \(state)") }
            XCTAssertEqual(reason, outcome)
            XCTAssertFalse(state.hubHasIt, "it never runs")
        }
        // Stopped elsewhere, cut off by a restart, or failed: it may have
        // done part of the work. Never "nothing reached it", never resent.
        for outcome in ["stopped", "interrupted", "failed"] {
            let ended = SupervisorActionResult.queued(duplicate: true, outcome: outcome)
            guard case let .unconfirmed(detail) = ended else { return XCTFail("\(outcome): \(ended)") }
            XCTAssertTrue(detail.contains("may have finished"), detail)
            XCTAssertTrue(ended.hubHasIt)
        }
    }

    func testNoResendOnItsOwnOnceTheHubNoLongerKeepsTheKey() {
        var outbox = SupervisorActionOutbox()
        let action = card.action(for: card.choices[0], origin: .watch)
        let start = Date(timeIntervalSince1970: 1_000_000)
        outbox.enqueue(action, now: start)
        outbox.markSending(action.id, now: start)
        outbox.apply(action.id, state: .failed("no connection to OpenAGI", retryable: true), now: start)
        outbox.markSending(action.id, now: start.addingTimeInterval(3600))
        outbox.apply(action.id, state: .failed("no connection to OpenAGI", retryable: true), now: start.addingTimeInterval(3600))
        XCTAssertEqual(outbox.entry(action.id)?.firstSentAt, start, "the first send, not the latest")
        outbox.expireReplays(now: start.addingTimeInterval(40 * 3600), window: 46 * 3600) { _ in true }
        XCTAssertEqual(outbox.nextToSend()?.id, action.id, "inside the window: still resent under its key")
        var relaunched = SupervisorActionOutbox.decode(outbox.encoded())
        relaunched.expireReplays(now: start.addingTimeInterval(47 * 3600), window: 46 * 3600) { _ in false }
        XCTAssertEqual(relaunched.nextToSend()?.id, action.id, "only keyed actions expire")
        relaunched.expireReplays(now: start.addingTimeInterval(47 * 3600), window: 46 * 3600) { _ in true }
        guard case .unconfirmed = relaunched.entry(action.id)!.state else { return XCTFail("may have run: never resent") }
        XCTAssertNil(relaunched.nextToSend())
    }

    func testTryAgainAfterTheKeyWindowNeverResendsTheOldKey() {
        let start = Date(timeIntervalSince1970: 1_000_000)
        let action = card.action(for: card.choices[0], origin: .watch)
        // Out of tries (no answer each time), Try again two days later.
        var exhausted = SupervisorActionOutbox()
        exhausted.enqueue(action, now: start)
        for _ in 0..<SupervisorActionOutbox.attemptsMax {
            exhausted.markSending(action.id, now: start)
            exhausted.apply(action.id, state: .failed("no connection to OpenAGI", retryable: true), now: start)
        }
        exhausted.retry(action.id, now: start.addingTimeInterval(49 * 3600))
        exhausted.expireReplays(now: start.addingTimeInterval(49 * 3600), window: 46 * 3600) { _ in true }
        guard case .unconfirmed = exhausted.entry(action.id)!.state else { return XCTFail("\(exhausted.entry(action.id)!.state)") }
        XCTAssertNil(exhausted.nextToSend(), "the old key is not sent again")
        // Refused (it ran nothing): Try again is a new key with its own window.
        var refused = SupervisorActionOutbox()
        refused.enqueue(action, now: start)
        refused.markSending(action.id, now: start)
        refused.apply(action.id, state: .failed("merge halted: CI is still running", retryable: false), now: start)
        refused.retry(action.id, now: start.addingTimeInterval(49 * 3600))
        refused.expireReplays(now: start.addingTimeInterval(49 * 3600), window: 46 * 3600) { _ in true }
        XCTAssertEqual(refused.nextToSend()?.keyRound, 1, "a new key goes out")
        XCTAssertNil(refused.entry(action.id)?.firstSentAt)
    }

    func testARefusalOnTheLastTryIsRetriedUnderANewKey() {
        var outbox = SupervisorActionOutbox()
        let action = card.action(for: card.choices[0], origin: .watch)
        outbox.enqueue(action)
        for _ in 0..<(SupervisorActionOutbox.attemptsMax - 1) {
            outbox.markSending(action.id)
            outbox.apply(action.id, state: .failed("no connection to OpenAGI", retryable: true))
        }
        outbox.markSending(action.id)
        outbox.apply(action.id, state: .failed("merge halted: CI is still running", retryable: false))
        XCTAssertEqual(outbox.entry(action.id)?.attempts, SupervisorActionOutbox.attemptsMax)
        outbox.retry(action.id)
        XCTAssertEqual(outbox.entry(action.id)?.keyRound, 1, "a refusal is kept under its key: a new key asks again")
    }

    func testALastTryCutOffByARelaunchWaitsForTheOwnerUnderItsKey() {
        var outbox = SupervisorActionOutbox()
        let action = card.action(for: card.choices[0], origin: .watch)
        outbox.enqueue(action)
        for _ in 0..<(SupervisorActionOutbox.attemptsMax - 1) {
            outbox.markSending(action.id)
            outbox.apply(action.id, state: .failed("no connection to OpenAGI", retryable: true))
        }
        outbox.markSending(action.id)   // the eighth, cut off
        var relaunched = SupervisorActionOutbox.decode(outbox.encoded())
        relaunched.recoverInterrupted()
        guard case let .failed(detail, false) = relaunched.entry(action.id)!.state else {
            return XCTFail("not \"will retry\" forever: \(relaunched.entry(action.id)!.state)")
        }
        XCTAssertTrue(detail.contains("Stopped after"), detail)
        relaunched.retry(action.id)
        XCTAssertEqual(relaunched.nextToSend()?.id, action.id, "the owner's Try again sends it")
        XCTAssertNil(relaunched.entry(action.id)?.keyRound, "it may have gone through: the same key")
    }

    func testAnInterruptedSendIsResentAfterRelaunchOnlyWhereThatCannotRunItTwice() {
        var outbox = SupervisorActionOutbox()
        let safe = card.action(for: card.choices[0], origin: .watch)
        let unsafe = card.action(for: card.choices[0], origin: .watch)
        outbox.enqueue(safe, pairing: "https://keys.example#mobile:a")
        outbox.enqueue(unsafe, pairing: "https://old.example#mobile:a")
        outbox.markSending(safe.id)
        outbox.markSending(unsafe.id)
        outbox.recoverInterrupted { $0.pairing == "https://keys.example#mobile:a" }
        guard case .failed(_, true) = outbox.entry(safe.id)!.state else { return XCTFail("resent under its key") }
        guard case .unconfirmed = outbox.entry(unsafe.id)!.state else { return XCTFail("may have run: never resent") }
        XCTAssertEqual(outbox.nextToSend()?.id, safe.id)
    }

    func testOutOfAutomaticTriesItWaitsForTheOwner() {
        var outbox = SupervisorActionOutbox()
        let action = card.action(for: card.choices[0], origin: .watch)
        outbox.enqueue(action)
        for _ in 0..<SupervisorActionOutbox.attemptsMax {
            outbox.markSending(action.id)
            outbox.apply(action.id, state: .failed("no connection to OpenAGI", retryable: true))
        }
        guard case let .failed(detail, retryable) = outbox.entry(action.id)!.state else { return XCTFail() }
        XCTAssertFalse(retryable, "no longer promises a retry")
        XCTAssertTrue(detail.contains("Stopped after"))
        XCTAssertNil(outbox.nextToSend())
        outbox.retry(action.id)
        XCTAssertEqual(outbox.nextToSend()?.id, action.id, "the owner's Try again sends it again")
        XCTAssertEqual(outbox.entry(action.id)?.attempts, 0)
    }

    func testAnActionOnlyGoesThroughThePairingItWasConfirmedFor() {
        var outbox = SupervisorActionOutbox()
        let action = card.action(for: card.choices[0], origin: .watch)
        outbox.enqueue(action, pairing: "https://a.example#mobile:a")
        XCTAssertNil(outbox.nextToSend(pairing: "https://b.example#mobile:b"), "never through another server")
        XCTAssertEqual(outbox.nextToSend(pairing: "https://a.example#mobile:a")?.id, action.id)
        let data = try! XCTUnwrap(outbox.encoded())
        XCTAssertEqual(SupervisorActionOutbox.decode(data).entry(action.id)?.pairing, "https://a.example#mobile:a")
        XCTAssertEqual(SupervisorWatchLink.decode(SupervisorWatchCommand.self, from: SupervisorWatchLink.encode(SupervisorWatchCommand.retry(actionId: action.id))),
                       .retry(actionId: action.id))
    }

    func testALateReportNeverUndoesTheHubsAnswer() {
        var outbox = SupervisorActionOutbox()
        let action = card.action(for: card.choices[0], origin: .watch)
        outbox.enqueue(action)
        // The hub refused a stale decision; the phone's first "queued"
        // report, sent by the slower channel, arrives after.
        outbox.apply(action.id, state: .sending)
        outbox.apply(action.id, state: .notSent(reason: "resolved", detail: "Nothing was sent."))
        outbox.apply(action.id, state: .queued)
        outbox.apply(action.id, state: .sending)
        outbox.markWithPhone(action.id)
        XCTAssertEqual(outbox.entry(action.id)?.state, .notSent(reason: "resolved", detail: "Nothing was sent."))
        // Sent stays sent.
        var sent = SupervisorActionOutbox()
        sent.enqueue(action)
        sent.apply(action.id, state: .delivered("Sent."))
        sent.apply(action.id, state: .failed("no connection to OpenAGI", retryable: true))
        sent.apply(action.id, state: .queued)
        XCTAssertEqual(sent.entry(action.id)?.state, .delivered("Sent."))
        // A failure that will be retried is not final: the retry shows.
        var retried = SupervisorActionOutbox()
        retried.enqueue(action)
        retried.apply(action.id, state: .failed("OpenAGI is restarting", retryable: true))
        retried.apply(action.id, state: .sending)
        XCTAssertEqual(retried.entry(action.id)?.state, .sending)
        retried.apply(action.id, state: .delivered("Sent."))
        XCTAssertEqual(retried.entry(action.id)?.state, .delivered("Sent."))
    }

    func testAReplyIsConfirmedWithItsExactText() {
        let reply = card.replyAction("Ship it after the docs build passes", origin: .watch)
        let text = SupervisorActionConfirmation.text(for: reply)
        XCTAssertTrue(text.lines.contains("Reply: Ship it after the docs build passes"), "\(text.lines)")
        var snapshot = SupervisorWatchSnapshot(hubReachable: true, cards: [card])
        snapshot.openCardIds = [card.id, "fq_past_the_first_20"]
        snapshot.pairing = "https://a.example#mobile:a"
        let decoded = SupervisorWatchLink.decode(SupervisorWatchSnapshot.self, from: SupervisorWatchLink.encode(snapshot))
        XCTAssertEqual(decoded?.openCardIds, [card.id, "fq_past_the_first_20"])
        XCTAssertEqual(decoded?.pairing, "https://a.example#mobile:a")
        // A confirmed Watch action keeps its pairing across the link, and the
        // hub never sees it.
        var stamped = reply
        stamped.pairing = "https://a.example#mobile:a"
        guard case let .act(sent)? = SupervisorWatchLink.decode(SupervisorWatchCommand.self, from: SupervisorWatchLink.encode(SupervisorWatchCommand.act(stamped))) else { return XCTFail() }
        XCTAssertEqual(sent.pairing, "https://a.example#mobile:a")
        XCTAssertNil(stamped.cardActBody()?["pairing"])
        // A catch-up acknowledgment names the OpenAGI whose catch-up was shown.
        let token = SupervisorCatchUp.SeenToken(at: "2026-11-30T12:00:00.000Z", revisions: [:])
        let seen = SupervisorWatchCommand.catchUpSeen(token, pairing: "https://a.example#mobile:a")
        XCTAssertEqual(SupervisorWatchLink.decode(SupervisorWatchCommand.self, from: SupervisorWatchLink.encode(seen)), seen)
    }

    func testWatchMessagesRoundTrip() throws {
        let action = card.action(for: card.choices[0], origin: .watch)
        let command = SupervisorWatchCommand.act(action)
        XCTAssertEqual(SupervisorWatchLink.decode(SupervisorWatchCommand.self, from: SupervisorWatchLink.encode(command)), command)
        let report = SupervisorPhoneReport.action(actionId: action.id, state: .held("Held."))
        XCTAssertEqual(SupervisorWatchLink.decode(SupervisorPhoneReport.self, from: SupervisorWatchLink.encode(report)), report)
        let snapshot = SupervisorWatchSnapshot(generatedAt: Date(timeIntervalSince1970: 1_800_000_000), hubReachable: true,
                                               cards: [card, itemsCard], actionStates: [action.id: .delivered("Sent.")])
        XCTAssertEqual(SupervisorWatchLink.decode(SupervisorWatchSnapshot.self, from: SupervisorWatchLink.encode(snapshot)), snapshot)
        XCTAssertNil(SupervisorWatchLink.decode(SupervisorWatchCommand.self, from: ["other": 1]))
    }

    func testTheHubsCatchUpDecodes() throws {
        let json = """
        {"generatedAt":"2026-11-29T20:00:00.000Z","since":null,"summary":"1 verified finished · 2 decisions need you.",
         "outcomes":[{"id":"aw_done","goal":"Ship the docs","project":null,"prRef":"fixture/repo#9","verifiedAt":"2026-11-29T19:45:00.000Z","verifiedBy":"owner","evidence":{"kind":"pr","ref":"fixture/repo#9","url":null}}],
         "actions":[{"id":"fa_4","at":"2026-11-29T19:55:00.000Z","kind":"resume","summary":"Resumed the docs session","label":"Resumed a stalled session","threadKey":null,"prRef":null}],
         "decisions":[{"cardId":"fq_merge","questionId":"fq_merge","revision":"0123456789abcdef","headline":"Merge PR #12?","project":"fixture","kind":"merge_ready","prRef":"fixture/repo#12","headSha":"abc1234def","recommendation":null,"choices":["Merge","Hold"],"openItems":null,"risky":false}],
         "unchangedDecisions":1,"openDecisions":2,"seenToken":{"at":"2026-11-29T20:00:00.000Z","revisions":{"fq_merge":"0123456789abcdef"}}}
        """
        let catchUp = try JSONDecoder().decode(SupervisorCatchUp.self, from: Data(json.utf8))
        XCTAssertEqual(catchUp.outcomes.first?.goal, "Ship the docs")
        XCTAssertEqual(catchUp.actions.first?.summary, "Resumed the docs session")
        XCTAssertEqual(catchUp.decisions.first?.choices, ["Merge", "Hold"])
        XCTAssertEqual(catchUp.seenToken.revisions["fq_merge"], "0123456789abcdef")
        XCTAssertNil(catchUp.seenToken.outcomesAt, "an older hub's token decodes")
        let paged = json.replacingOccurrences(of: #""seenToken":{"at":"2026-11-29T20:00:00.000Z","#,
                                              with: #""moreOutcomes":3,"seenToken":{"at":"2026-11-29T20:00:00.000Z","outcomesAt":"2026-11-29T19:45:00.000Z","actionsAt":"2026-11-29T20:00:00.000Z","#)
        let next = try JSONDecoder().decode(SupervisorCatchUp.self, from: Data(paged.utf8))
        XCTAssertEqual(next.moreOutcomes, 3)
        XCTAssertEqual(next.seenToken.outcomesAt, "2026-11-29T19:45:00.000Z")
        XCTAssertNil(catchUp.actionsUnavailable, "an older hub sends neither flag")
        let unread = json.replacingOccurrences(of: #""unchangedDecisions":1"#, with: #""actionsUnavailable":true,"outcomesUnavailable":true,"unchangedDecisions":1"#)
        let partial = try JSONDecoder().decode(SupervisorCatchUp.self, from: Data(unread.utf8))
        XCTAssertEqual(partial.actionsUnavailable, true)
        XCTAssertEqual(partial.outcomesUnavailable, true)
        // Unreadable history with nothing else to report is still shown.
        var onlyUnavailable = partial
        onlyUnavailable.outcomes = []
        onlyUnavailable.actions = []
        onlyUnavailable.decisions = []
        XCTAssertFalse(onlyUnavailable.isEmpty)
        onlyUnavailable.outcomesUnavailable = nil
        onlyUnavailable.actionsUnavailable = nil
        XCTAssertTrue(onlyUnavailable.isEmpty)
        XCTAssertFalse(catchUp.isEmpty)
    }
}
