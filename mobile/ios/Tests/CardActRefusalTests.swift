import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

/// A card action OpenAGI answered but did not accept is said in the hub's
/// words with its HTTP status, never "Can't reach OpenAGI.". Synthetic data.
final class CardActRefusalTests: XCTestCase {
    private func client(status: Int, body: String) -> DaemonClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        StubProtocol.failure = nil
        StubProtocol.handler = { request in
            (HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
        return DaemonClient(server: URL(string: "http://mac.tail1234.ts.net:43210")!, nodeID: "mobile:abc",
                            token: String(repeating: "b", count: 43), session: URLSession(configuration: config))
    }

    private func refusal(status: Int, body: String) async throws -> FleetCardActRefusal {
        do {
            _ = try await client(status: status, body: body).fleetActCard(id: "fq_merge", op: "merge")
            XCTFail("expected a refusal")
            throw DaemonError.malformedResponse
        } catch let refusal as FleetCardActRefusal {
            return refusal
        }
    }

    func testUnmappedStatusesCarryTheHubsReason() async throws {
        let server = try await refusal(status: 500, body: #"{"error":"The fleet supervisor failed on POST /fleet/api/cards/fq_merge/act (Error, ref fre_0a1b2c3d). It may have partly run: check the card or chat before trying again; it is not retried automatically.","errorRef":"fre_0a1b2c3d","ran":"unknown"}"#)
        XCTAssertEqual(server.status, 500)
        XCTAssertFalse(server.nothingSent, "a 500 may have partly run")
        let text = SupervisorFormat.refusalNote(server, op: "merge").text
        XCTAssertTrue(text.hasPrefix("OpenAGI refused (HTTP 500): The fleet supervisor failed"), text)
        XCTAssertFalse(text.contains("Nothing was merged"), "not proven")
        XCTAssertFalse(text.contains("Can't reach"))

        let bad = try await refusal(status: 400, body: #"{"error":"Option value is too long."}"#)
        XCTAssertTrue(bad.nothingSent)
        XCTAssertEqual(SupervisorFormat.refusalNote(bad, op: "merge").text,
                       "OpenAGI refused (HTTP 400): Option value is too long. Nothing was merged.")
        XCTAssertEqual(SupervisorFormat.refusalNote(bad, op: "answer").text,
                       "OpenAGI refused (HTTP 400): Option value is too long. Nothing was sent.")

        let gateway = try await refusal(status: 502, body: "<html>Bad Gateway</html>")
        XCTAssertEqual(SupervisorFormat.refusalNote(gateway, op: "merge").text, "OpenAGI refused (HTTP 502): no reason given.")
    }

    func testAStaleDecisionSaysItChangedBeforeItWasSent() async throws {
        let stale = try await refusal(status: 409, body: #"{"error":"The pull request moved to a new head (def5678). Nothing was sent; review it again.","code":"stale","reason":"superseded","sent":false}"#)
        XCTAssertTrue(stale.stale)
        XCTAssertFalse(stale.isAlreadyHandled)
        XCTAssertTrue(stale.nothingSent)
        XCTAssertEqual(SupervisorFormat.refusalNote(stale, op: "merge").text,
                       "This decision changed before it was sent. Nothing was sent. Review it again.")
        XCTAssertEqual(SupervisorFormat.refusalNote(stale, op: "answer").text, FleetCardActRefusal.staleText)
        XCTAssertTrue(SupervisorFormat.refusalNote(stale, op: "answer").isAlert)
    }

    func testAlreadyResolvedStaleRefusalSyncsStateWithoutFalseChangeError() async throws {
        let resolved = try await refusal(status: 409, body: #"{"error":"This decision was already answered or resolved. Nothing was sent.","code":"stale","reason":"resolved","sent":false,"state":{"mode":"auto","enabled":true,"running":true,"cards":[],"questions":[]}}"#)
        XCTAssertTrue(resolved.stale)
        XCTAssertTrue(resolved.isAlreadyHandled)
        XCTAssertNotNil(resolved.state, "409 stale must decode attached fresh state for immediate sync")
        let note = SupervisorFormat.refusalNote(resolved, op: "answer")
        XCTAssertEqual(note.text, FleetCardActRefusal.alreadyHandledText)
        XCTAssertFalse(note.isAlert)
    }

    func testDisplayChoicesExposesRealOptionsOnSpecializedCiFailedCards() {
        let view = SupervisorDecisionView(
            version: 1,
            goal: .init(title: "buildbetter #10325", text: "Preserve paid signup attribution", unknown: false),
            status: .init(done: [], blocked: ["Needs Default access"], unverified: [], prs: [], unknown: false),
            decision: .init(question: "Choose how to unblock the evidence", options: [
                .init(value: "provide workspace access", label: "Provide workspace access", consequence: "Lets agent verify booking proof", adminBypass: false, recommended: true),
                .init(value: "send redacted receipt", label: "Send redacted receipt", consequence: "Verifies without workspace access", adminBypass: false, recommended: false)
            ], unknown: false),
            recommendation: .init(option: "provide workspace access", label: "Provide workspace access", why: "Unblocks proof", unknown: false)
        )
        let card = SupervisorCard(
            id: "fq_10325",
            kind: "ci_failed",
            headline: "buildbetter #10325: provide booking proof?",
            options: ["provide workspace access", "send redacted receipt", "open thread"],
            primaryAction: SupervisorCardAction(op: "fix_ci", label: "Fix CI", value: "fix_ci"),
            decisionView: view
        )
        XCTAssertFalse(DecisionContract.ownsActions(card))
        XCTAssertTrue(DecisionContract.choices(for: card).isEmpty)
        let displayed = DecisionContract.displayChoices(for: card)
        XCTAssertEqual(displayed.map(\.label), ["Provide workspace access", "Send redacted receipt"])
    }

    func testAnUnreadableReplyMayHaveGoneThrough() async throws {
        let unreadable = try await refusal(status: 200, body: "not json")
        XCTAssertTrue(unreadable.unreadable)
        let text = SupervisorFormat.refusalNote(unreadable, op: "merge").text
        XCTAssertTrue(text.contains("couldn't read the reply"), text)
        XCTAssertTrue(text.contains("may have gone through"), text)
        XCTAssertFalse(text.contains("Nothing was merged"))
    }

    func testStatusesTheAppAlreadyExplainsKeepTheirMeaning() async throws {
        for (status, expected) in [(404, DaemonError.notFound), (409, DaemonError.conflict), (401, DaemonError.unauthorized)] {
            // (A 409 without code "stale" is still "already answered".)
            do {
                _ = try await client(status: status, body: #"{"error":"x"}"#).fleetActCard(id: "fq_merge", op: "merge")
                XCTFail("expected \(status) to throw")
            } catch let error as DaemonError {
                XCTAssertEqual(error, expected)
            }
        }
    }

    func testASendThatMayHaveReachedOpenAGIIsNeverResentAutomatically() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        let client = DaemonClient(server: URL(string: "http://mac.tail1234.ts.net:43210")!, nodeID: "mobile:abc",
                                  token: String(repeating: "b", count: 43), session: URLSession(configuration: config))
        let card = SupervisorWatchCard(id: "fq_fix", headline: "Fix CI?", recipient: "Supervisor",
                                       choices: [.init(label: "Fix CI", op: "fix_ci", value: "fix_ci")])
        let action = card.action(for: card.choices[0], origin: .watch)
        defer { StubProtocol.failure = nil }
        // The response was lost after the request may have gone out: the hub
        // forgets keys (by age and by count), so a late resend could act twice.
        StubProtocol.failure = URLError(.timedOut)
        guard case .unconfirmed = await client.actOnCard(action) else { return XCTFail("may have run: never resent") }
        // Proven never sent: retried.
        StubProtocol.failure = URLError(.notConnectedToInternet)
        if case .failed(_, true) = await client.actOnCard(action) {} else { XCTFail("offline is retried") }
        // A server error (a proxy's 502 after forwarding) does not prove it
        // never ran either; a rate limit does.
        StubProtocol.failure = nil
        for status in [500, 502, 503, 504] {
            StubProtocol.handler = { request in
                (HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, Data("<html>Bad Gateway</html>".utf8))
            }
            guard case .unconfirmed = await client.actOnCard(action) else { return XCTFail("HTTP \(status) may have run: never resent") }
        }
        StubProtocol.handler = { request in
            (HTTPURLResponse(url: request.url!, statusCode: 429, httpVersion: nil, headerFields: nil)!, Data(#"{"error":"Too many requests"}"#.utf8))
        }
        if case .failed(_, true) = await client.actOnCard(action) {} else { XCTFail("a rate limit is retried") }
    }

    func testTransportFailuresStillSayCantReach() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        StubProtocol.failure = URLError(.cannotConnectToHost)
        defer { StubProtocol.failure = nil }
        let client = DaemonClient(server: URL(string: "http://mac.tail1234.ts.net:43210")!, nodeID: "mobile:abc",
                                  token: String(repeating: "b", count: 43), session: URLSession(configuration: config))
        do {
            _ = try await client.fleetActCard(id: "fq_merge", op: "merge")
            XCTFail("expected a transport error")
        } catch let error as DaemonError {
            XCTAssertEqual(SupervisorFormat.failureNote(error).text, "Can't reach OpenAGI.")
        }
    }

    func testAHaltedMergeSaysNothingWasMerged() throws {
        let halted = try JSONDecoder().decode(FleetCardActResult.self, from: Data(#"""
        {"result":{"ok":false,"kind":"merge","status":"halted","reason":"blocked","haltClass":"policy","detail":"Required review missing"}}
        """#.utf8))
        XCTAssertEqual(SupervisorFormat.cardActNote(halted), .init(text: "Required review missing. Nothing was merged.", isAlert: true))
        // GitHub could not confirm it (or saw it merged at another head): it
        // may have merged, so no "nothing was merged".
        let unconfirmed = try JSONDecoder().decode(FleetCardActResult.self, from: Data(#"""
        {"result":{"ok":false,"kind":"merge","status":"halted","reason":"merge_unconfirmed","haltClass":"unknown","detail":"fixture/repo#12 may have merged: check it on GitHub before trying again."}}
        """#.utf8))
        XCTAssertEqual(SupervisorFormat.cardActNote(unconfirmed),
                       .init(text: "fixture/repo#12 may have merged: check it on GitHub before trying again.", isAlert: true))
        // An older hub without a halt class: no claim either way.
        let legacy = try JSONDecoder().decode(FleetCardActResult.self, from: Data(#"""
        {"result":{"ok":false,"kind":"merge","status":"merge_blocked","detail":"Required review missing"}}
        """#.utf8))
        XCTAssertFalse(SupervisorFormat.cardActNote(legacy).text.contains("Nothing was merged"))
        // Still running when the hub answered: its own words, not "merged".
        let running = try JSONDecoder().decode(FleetCardActResult.self, from: Data(#"""
        {"result":{"ok":false,"kind":"unconfirmed","status":"unconfirmed","outcome":"ambiguous","stillRunning":true,"detail":"OpenAGI is still working on this. It may go through: check the card before sending it again. It is not resent automatically."}}
        """#.utf8))
        let note = SupervisorFormat.cardActNote(running)
        XCTAssertTrue(note.text.hasPrefix("OpenAGI is still working on this."), note.text)
        XCTAssertFalse(note.text.contains("Nothing was merged"))
    }

    func testLiveCardUsesExactTargetAndReplacesSnapshotActions() async throws {
        let sha = String(repeating: "a", count: 40)
        let wire = #"{"id":"fq_merge","kind":"merge_ready","mergeCandidate":true,"prRef":"org/app#42","headSha":"aaaaaaaaaa","primaryAction":{"op":"merge","label":"Merge PR"},"extraActions":[{"op":"merge_and_deploy","label":"Merge and deploy"}]}"#
        var card = try JSONDecoder().decode(SupervisorCard.self, from: Data(wire.utf8))
        XCTAssertTrue(card.usesLiveMerge)
        XCTAssertTrue(NeedsYouActions(card: card).decisions.isEmpty, "the separate live control owns these actions")
        XCTAssertFalse(card.replacesMerge("Hold merge"))
        for mode in ["merge", "admin_merge"] {
            let hub = client(status: 200, body: #"{"mode":"\#(mode)","headSha":"\#(sha)","baseRef":"main","prRef":"org/app#42"}"#)
            let options = try await hub.fleetMergeOptions(id: card.id)
            let target = try XCTUnwrap(options.expected(for: card))
            XCTAssertEqual(target["prRef"] as? String, card.prRef)
            XCTAssertEqual(target["headSha"] as? String, sha)
            XCTAssertEqual(target["baseRef"] as? String, "main")
            XCTAssertEqual(target["ordinaryOnly"] as? Bool, mode == "merge" ? true : nil)
            XCTAssertEqual(target["reviewWaiver"] as? Bool, mode == "admin_merge" ? true : nil)
            var changed = card
            changed.headSha = "bbbbbbbbbb"
            XCTAssertNil(options.expected(for: changed))
            changed = card
            changed.prRef = "org/app#43"
            XCTAssertNil(options.expected(for: changed))
        }
        let blocked = try await client(status: 200, body: #"{"mode":null,"detail":"Checks are running."}"#).fleetMergeOptions(id: card.id)
        XCTAssertNil(blocked.expected(for: card))
        card.mergeCandidate = false
        XCTAssertEqual(NeedsYouActions(card: card).decisions.first?.op, "merge")
    }

    func testCachedAdminMergeFlagCannotInventAnAdminButton() {
        let view = SupervisorDecisionView(
            goal: .init(title: "Fix Loopit call privacy access", text: nil, unknown: false),
            status: .init(done: [], blocked: ["Waiting on Nikhil's approval"], unverified: [], prs: [], unknown: false),
            decision: .init(
                question: "Authorize merge after Nikhil approves PR #11137?",
                options: [
                    .init(value: "authorize after approval", label: "Authorize after approval", consequence: nil, adminBypass: false, recommended: true),
                    .init(value: "hold merge", label: "Hold merge", consequence: nil, adminBypass: false, recommended: false)
                ],
                unknown: false
            ),
            recommendation: .init(option: "authorize after approval", label: "Authorize after approval", why: "Wait for review.", unknown: false),
            unknowns: [],
            evidence: []
        )
        let card = SupervisorCard(
            id: "fq_11137",
            questionId: "fq_11137",
            adminMergeEligible: true,
            kind: "agent-ask",
            headline: "buildbetter #11137: authorize merge after review?",
            prRef: "buildbetter-app/buildbetter#11137",
            options: ["authorize after approval", "hold merge"],
            decisionView: view
        )
        let choices = DecisionContract.choices(for: card)
        let adminChoice = choices.first { $0.label == "Admin merge" }
        XCTAssertNil(adminChoice)
        XCTAssertEqual(choices.map(\.label), ["Authorize after approval", "Hold merge"])
    }
}
