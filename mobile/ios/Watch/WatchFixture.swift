import Foundation
import SupervisorChannelsKit
import SwiftUI

/// Synthetic data for screenshots and UI tests (`--ui-watch-fixture`), and
/// `--ui-watch-screen=<home|card|ask|items|confirm|talk|outbox|catchup>` to open
/// one screen directly. Never used without the launch argument.
@MainActor
enum WatchFixture {
    static let merge = SupervisorWatchCard(
        id: "fq_fixture_merge", revision: "0123456789abcdef", headline: "Merge fixture PR #12?", detail: "CI is green and the review is approved.",
        project: "fixture", prRef: "fixture/repo#12", headSha: "abc1234def", recommendation: "Merge", recipient: "Fixture docs session",
        choices: [.init(label: "Merge", op: "merge", value: "merge", recommended: true), .init(label: "Hold", op: "defer", value: "hold")],
        canReply: true)
    /// An agent waiting on an answer: no decision choices, only quick replies.
    static let ask = SupervisorWatchCard(
        id: "fq_fixture_ask", revision: "a1b2c3d4e5f60708", headline: "Which accent for dark mode?",
        detail: "The agent is waiting for your answer before it can continue.", project: "fixture",
        recipient: "Fixture design session", canReply: true, quickReplies: ["Indigo", "Teal", "Match the light theme"])
    static let items = SupervisorWatchCard(
        id: "fq_fixture_items", revision: "fedcba9876543210", headline: "Release plan: 2 questions", project: "fixture", recipient: "Fixture release session",
        items: [.init(itemId: "q1", question: "Use the staging bucket?", choices: ["Yes", "No"], recommendation: "Yes", status: "delivered"),
                .init(itemId: "q2", question: "Ship today or tomorrow?", choices: ["Today", "Tomorrow"], recommendation: "Tomorrow")])

    static func load(into store: WatchStore) {
        let catchUpJSON = """
        {"generatedAt":"2026-11-29T20:00:00.000Z","since":"2026-11-29T08:00:00.000Z","summary":"1 verified finished · 1 handled by Supervisor · 2 decisions need you.",
         "outcomes":[{"id":"aw_fixture","goal":"Ship the fixture docs","project":"fixture","prRef":"fixture/repo#9","verifiedAt":"2026-11-29T19:45:00.000Z","verifiedBy":"owner"}],
         "actions":[{"id":"fa_fixture","at":"2026-11-29T19:55:00.000Z","summary":"Resumed the fixture docs session","label":"Resumed a stalled session"}],
         "decisions":[{"cardId":"fq_fixture_merge","revision":"0123456789abcdef","headline":"Merge fixture PR #12?","project":"fixture","prRef":"fixture/repo#12","choices":["Merge","Hold"]},
                      {"cardId":"fq_fixture_items","revision":"fedcba9876543210","headline":"Release plan: 2 questions","project":"fixture","choices":[],"openItems":1}],
         "unchangedDecisions":0,"openDecisions":2,"seenToken":{"at":"2026-11-29T20:00:00.000Z","revisions":{}}}
        """
        let catchUp = try? JSONDecoder().decode(SupervisorCatchUp.self, from: Data(catchUpJSON.utf8))
        var outbox = SupervisorActionOutbox()
        let sent = merge.action(for: merge.choices[1], origin: .watch)
        outbox.enqueue(sent)
        outbox.apply(sent.id, state: .held("Held: waiting on a permission prompt in the agent's chat. It goes out by itself once that is answered."))
        let queued = SupervisorDeviceAction(id: "watch-act-fixture-queued", kind: .chat(text: "What does that unblock?"),
                                            target: SupervisorActionTarget(headline: "Supervisor chat"), label: "Send", origin: .watch)
        outbox.enqueue(queued)
        let stale = items.action(answering: items.items[0], with: "Yes", origin: .watch)
        outbox.enqueue(stale)
        outbox.apply(stale.id, state: .notSent(reason: "answered", detail: "Those questions were already answered. Nothing was sent."))
        store.loadFixture(
            snapshot: SupervisorWatchSnapshot(generatedAt: Date().addingTimeInterval(-120), hubReachable: true, cards: [merge, ask, items], catchUp: catchUp),
            outbox: outbox,
            transcripts: ["rec-fixture": .ready("What does that unblock?")])
    }

    /// `--ui-watch-chat=<text>` (end-to-end smoke only): open the real
    /// confirmation for a Supervisor message, as after hold-to-talk, bound
    /// to the pairing the phone showed this Watch (as the Talk screen does).
    static var chatConfirm: AnyView? {
        guard let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--ui-watch-chat=") }) else { return nil }
        return AnyView(WatchChatSmokeView(text: String(arg.dropFirst("--ui-watch-chat=".count))))
    }

    static var screen: AnyView? {
        guard ProcessInfo.processInfo.arguments.contains("--ui-watch-fixture"),
              let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--ui-watch-screen=") }) else { return nil }
        switch String(arg.dropFirst("--ui-watch-screen=".count)) {
        case "card": return AnyView(WatchCardView(cardId: merge.id))
        case "ask": return AnyView(WatchCardView(cardId: ask.id))
        case "items": return AnyView(WatchCardView(cardId: items.id))
        case "confirm": return AnyView(WatchConfirmView(action: merge.action(for: merge.choices[0], origin: .watch), onClose: {}))
        case "talk": return AnyView(WatchTalkView())
        case "outbox": return AnyView(WatchOutboxView())
        case "catchup":
            guard let catchUp = WatchStore.shared.snapshot?.catchUp else { return nil }
            return AnyView(WatchCatchUpView(catchUp: catchUp))
        default: return nil
        }
    }
}

/// Waits for the phone's snapshot (its pairing), then opens the confirmation
/// once, with the action stamped like any Watch action.
private struct WatchChatSmokeView: View {
    let text: String
    @Environment(WatchStore.self) private var store
    @State private var action: SupervisorDeviceAction?

    var body: some View {
        Group {
            if let action {
                WatchConfirmView(action: action, onClose: {})
            } else {
                ProgressView("Waiting for your iPhone…")
            }
        }
        .onAppear(perform: prepare)
        .onChange(of: store.snapshot?.pairing) { prepare() }
    }

    private func prepare() {
        guard action == nil, store.snapshot?.pairing != nil else { return }
        action = store.prepared(SupervisorDeviceAction(id: SupervisorDeviceAction.newID(prefix: "watch"), kind: .chat(text: text),
                                                       target: SupervisorActionTarget(headline: "Supervisor chat"), label: "Send", origin: .watch))
    }
}
