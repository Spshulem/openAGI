import Foundation
import SupervisorChannelsKit
import SwiftUI

/// Synthetic data for screenshots and UI tests (`--ui-watch-fixture` or
/// `--store-watch`), and `--ui-watch-screen=<home|card|ask|items|confirm|talk|outbox|catchup>`
/// to open one screen directly. Never used without the launch argument.
@MainActor
enum WatchFixture {
    static var isStoreWatch: Bool { ProcessInfo.processInfo.arguments.contains("--store-watch") }
    static var isUIWatchFixture: Bool { ProcessInfo.processInfo.arguments.contains("--ui-watch-fixture") }
    static var isAnyFixture: Bool { isUIWatchFixture || isStoreWatch }

    // MARK: - E2E / UI test fixture (`--ui-watch-fixture`)

    static let merge = SupervisorWatchCard(
        id: "fq_fixture_merge", revision: "0123456789abcdef", headline: "Merge fixture PR #12?", detail: "CI is green and the review is approved.",
        project: "fixture", prRef: "fixture/repo#12", headSha: "abc1234def", recommendation: "Merge", recipient: "Fixture docs session",
        choices: [.init(label: "Merge", op: "merge", value: "merge", recommended: true), .init(label: "Hold", op: "defer", value: "hold")],
        canReply: true)
    /// An agent waiting on an answer: no decision choices, only quick replies.
    static let ask = SupervisorWatchCard(
        id: "fq_fixture_ask", revision: "a1b2c3d4e5f60708", headline: "Which accent for dark mode?",
        project: "Design",
        recipient: "Fixture design session", canReply: true, quickReplies: ["Indigo", "Teal", "Match the light theme"])
    static let items = SupervisorWatchCard(
        id: "fq_fixture_items", revision: "fedcba9876543210", headline: "Release plan: 2 questions", project: "fixture", recipient: "Fixture release session",
        items: [.init(itemId: "q1", question: "Use the staging bucket?", choices: ["Yes", "No"], recommendation: "Yes", status: "delivered"),
                .init(itemId: "q2", question: "Ship today or tomorrow?", choices: ["Today", "Tomorrow"], recommendation: "Tomorrow")])

    // MARK: - App Store 1.2 Watch fixture (`--store-watch`)

    static let storeMerge = SupervisorWatchCard(
        id: "fq_store_merge", revision: "9d54d07a12345678", headline: "Merge PR #412 — OpenAGI 1.2?",
        detail: "CI green across iPhone, Duo & iPad.",
        project: "OpenAGI", prRef: "northstar/openagi#412", headSha: "9d54d07",
        recommendation: "Merge PR #412", recipient: "Codex · OpenAGI 1.2",
        choices: [
            .init(label: "Merge PR #412", op: "merge", value: "merge", recommended: true),
            .init(label: "Hold", op: "defer", value: "hold")
        ],
        canReply: true)
    static let storeKey = SupervisorWatchCard(
        id: "fq_store_key", revision: "4a8b1c9e87654321", headline: "Approve staging key rotation?",
        detail: "us-east-2 & eu-west-1 probes passed.",
        project: "Harbor", prRef: "northstar/harbor#118",
        recommendation: "Approve", recipient: "Paseo · Harbor",
        choices: [
            .init(label: "Approve", op: "approve", value: "approve", recommended: true),
            .init(label: "Defer", op: "defer", value: "defer")
        ],
        canReply: true)

    static func load(into store: WatchStore) {
        if isStoreWatch {
            loadStore(into: store)
            return
        }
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
        var snapshot = SupervisorWatchSnapshot(generatedAt: Date().addingTimeInterval(-120), hubReachable: true, cards: [merge, ask, items], catchUp: catchUp)
        snapshot.glance = SupervisorGlance(needsYou: 2, running: 4, waitingCi: 1, blocked: 0, total: 8,
                                           topDecision: merge.headline, observedAt: Date().addingTimeInterval(-120))
        store.loadFixture(
            snapshot: snapshot,
            outbox: outbox,
            transcripts: ["rec-fixture": .ready("What does that unblock?")])
        // The Supervisor's answer to the queued Watch message (Talk screen).
        store.speakReplies = false
        store.apply(.reply(actionId: queued.id, text: "It unblocks the release: merge PR #12 and the docs session can ship tomorrow."))
    }

    private static func loadStore(into store: WatchStore) {
        let catchUpJSON = """
        {"generatedAt":"2026-12-10T09:41:00.000Z","since":"2026-12-10T07:00:00.000Z","summary":"3 shipped · 2 auto-unblocked · 2 decisions need you.",
         "outcomes":[{"id":"aw_store_1","goal":"Shipped OpenAGI 1.2 onboarding & Duo polish","project":"OpenAGI","prRef":"northstar/openagi#410","verifiedAt":"2026-12-10T09:15:00.000Z","verifiedBy":"owner"},
                     {"id":"aw_store_2","goal":"Streaming edge cache benchmarks (p95 -42%)","project":"Atlas API","prRef":"northstar/atlas-api#289","verifiedAt":"2026-12-10T08:40:00.000Z","verifiedBy":"owner"},
                     {"id":"aw_store_3","goal":"Verified staging key probes across 2 regions","project":"Harbor","prRef":"northstar/harbor#118","verifiedAt":"2026-12-10T08:10:00.000Z","verifiedBy":"owner"}],
         "actions":[{"id":"fa_store_1","at":"2026-12-10T09:20:00.000Z","summary":"Re-ran iPad UI suite — all checks green","label":"Auto-unblocked CI"},
                    {"id":"fa_store_2","at":"2026-12-10T09:30:00.000Z","summary":"Resumed Atlas API cache benchmark run","label":"Resumed a stalled session"}],
         "decisions":[{"cardId":"fq_store_merge","revision":"9d54d07a12345678","headline":"Merge PR #412 — OpenAGI 1.2?","project":"OpenAGI","prRef":"northstar/openagi#412","choices":["Merge PR #412","Hold"]},
                      {"cardId":"fq_store_key","revision":"4a8b1c9e87654321","headline":"Approve staging key rotation?","project":"Harbor","prRef":"northstar/harbor#118","choices":["Approve","Defer"]}],
         "unchangedDecisions":0,"openDecisions":2,"seenToken":{"at":"2026-12-10T09:41:00.000Z","revisions":{}}}
        """
        let catchUp = try? JSONDecoder().decode(SupervisorCatchUp.self, from: Data(catchUpJSON.utf8))
        var outbox = SupervisorActionOutbox()
        let delivered = SupervisorDeviceAction(
            id: "watch-act-store-delivered",
            kind: .chat(text: "Hold Atlas deploy until PR #412 merges."),
            target: SupervisorActionTarget(headline: "Supervisor chat"),
            label: "Send",
            origin: .watch
        )
        outbox.enqueue(delivered)
        outbox.apply(delivered.id, state: .delivered("Sent to Supervisor."))
        store.loadFixture(
            snapshot: SupervisorWatchSnapshot(generatedAt: Date().addingTimeInterval(-60), hubReachable: true, cards: [storeMerge, storeKey], catchUp: catchUp),
            outbox: outbox,
            transcripts: ["rec-store": .ready("Merge PR #412 once iPad checks finish.")],
            phoneReachable: true)
    }

    /// `--ui-watch-chat=<text>` (end-to-end smoke only): open the real
    /// confirmation for a Supervisor message, as after hold-to-talk, bound
    /// to the pairing the phone showed this Watch (as the Talk screen does).
    static var chatConfirm: AnyView? {
        guard let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--ui-watch-chat=") }) else { return nil }
        return AnyView(WatchChatSmokeView(text: String(arg.dropFirst("--ui-watch-chat=".count))))
    }

    static var screen: AnyView? {
        guard isAnyFixture,
              let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--ui-watch-screen=") }) else { return nil }
        let primaryCard = isStoreWatch ? storeMerge : merge
        let secondaryCard = isStoreWatch ? storeKey : items
        switch String(arg.dropFirst("--ui-watch-screen=".count)) {
        case "card": return AnyView(WatchCardView(cardId: primaryCard.id))
        case "ask" where !isStoreWatch: return AnyView(WatchCardView(cardId: ask.id))
        case "items": return AnyView(WatchCardView(cardId: secondaryCard.id))
        case "confirm": return AnyView(WatchConfirmView(action: primaryCard.action(for: primaryCard.choices[0], origin: .watch), onClose: {}))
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
