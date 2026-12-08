import SupervisorChannelsKit
import SwiftUI

/// Home: what changed since the owner last looked, then the decisions
/// waiting, hold-to-talk, and where recent actions are.
struct WatchHomeView: View {
    @Environment(WatchStore.self) private var store

    var body: some View {
        List {
            if let catchUp = store.snapshot?.catchUp, !catchUp.isEmpty {
                NavigationLink {
                    WatchCatchUpView(catchUp: catchUp, pairing: store.snapshot?.pairing)
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Since you last looked").font(.footnote.weight(.semibold))
                        Text(catchUp.summary).font(.caption2).foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("watch-catch-up-row")
            }
            Section("Needs you") {
                let cards = store.snapshot?.cards ?? []
                if cards.isEmpty {
                    Text(store.snapshot == nil ? "Open OpenAGI on your iPhone once to connect." : "Nothing needs you.")
                        .font(.caption).foregroundStyle(.secondary)
                }
                ForEach(cards) { card in
                    NavigationLink { WatchCardView(cardId: card.id) } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(card.headline).font(.footnote).lineLimit(3)
                            if let line = [card.project, card.prRef].compactMap({ $0 }).first {
                                Text(line).font(.caption2).foregroundStyle(.secondary)
                            }
                            if !store.pending(forCard: card.id).isEmpty {
                                Text("Sending…").font(.caption2).foregroundStyle(.orange)
                            }
                        }
                    }
                    .accessibilityIdentifier("watch-card-\(card.id)")
                }
            }
            Section {
                NavigationLink { WatchTalkView() } label: {
                    Label("Talk to Supervisor", systemImage: "mic.fill")
                }
                .accessibilityIdentifier("watch-talk")
                if !store.outbox.entries.isEmpty {
                    NavigationLink { WatchOutboxView() } label: {
                        Label("Sent and queued", systemImage: "tray.full")
                    }
                    .accessibilityIdentifier("watch-outbox")
                }
            }
            Section {
                Text(freshness).font(.caption2).foregroundStyle(.secondary)
                    .accessibilityIdentifier("watch-freshness")
            }
        }
        .navigationTitle("Supervisor")
        .onAppear { store.refresh() }
    }

    private var freshness: String {
        guard let snapshot = store.snapshot else { return "Not connected yet." }
        let age = RelativeDateTimeFormatter().localizedString(for: snapshot.generatedAt, relativeTo: Date())
        if !snapshot.hubReachable { return "Your iPhone couldn't reach OpenAGI \(age). Actions wait until it can." }
        return store.phoneReachable ? "Updated \(age)." : "Updated \(age). iPhone out of reach: actions wait in a queue."
    }
}

/// One decision: what it is, the recommendation, and its exact choices. A
/// card with several questions is answered one question at a time (or in
/// the iPhone's walkthrough), never all at once.
struct WatchCardView: View {
    let cardId: String
    @Environment(WatchStore.self) private var store
    @State private var confirming: SupervisorDeviceAction?
    @State private var reply = ""

    var body: some View {
        // The confirm sheet hangs off the Group, not the card: when another
        // device closes this decision mid-confirm, the sheet stays and says
        // nothing was sent instead of silently disappearing.
        Group {
            content
        }
        .sheet(item: $confirming) { action in
            WatchConfirmView(action: action) { confirming = nil }
        }
    }

    @ViewBuilder private var content: some View {
        if let card = store.snapshot?.cards.first(where: { $0.id == cardId }) {
            List {
                Section {
                    Text(card.headline).font(.headline)
                    if let detail = card.detail { Text(detail).font(.caption).foregroundStyle(.secondary) }
                    if let pr = card.prRef {
                        Text(card.headSha.map { "\(pr) at \(String($0.prefix(7)))" } ?? pr).font(.caption2)
                    }
                    if let recommendation = card.recommendation {
                        Text("Recommended: \(recommendation)").font(.caption2).foregroundStyle(.green)
                    }
                }
                ForEach(store.pending(forCard: card.id)) { entry in
                    Text(entry.state.statusText).font(.caption2).foregroundStyle(.orange)
                }
                if card.hasItems {
                    Section("Questions") {
                        ForEach(card.items) { item in
                            if item.isOpen {
                                NavigationLink { WatchItemView(cardId: card.id, itemId: item.itemId) } label: {
                                    Text(item.question).font(.footnote).lineLimit(3)
                                }
                            } else {
                                Label(item.question, systemImage: "checkmark").font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        Button("Open all on iPhone") { store.openOnPhone(cardId: card.id) }
                            .accessibilityIdentifier("watch-open-on-phone")
                    }
                } else {
                    Section {
                        ForEach(card.choices) { choice in
                            Button(choice.recommended ? "\(choice.label) (recommended)" : choice.label) {
                                confirming = store.prepared(card.action(for: choice, origin: .watch))
                            }
                            .tint(choice.destructive ? Color.red : (choice.recommended ? Color.green : nil))
                            .accessibilityIdentifier("watch-choice-\(choice.label)")
                        }
                        if card.canReply, let quick = card.quickReplies, !quick.isEmpty {
                            ForEach(quick, id: \.self) { text in
                                Button {
                                    confirming = store.prepared(card.replyAction(text, origin: .watch))
                                } label: {
                                    Label(text, systemImage: "arrowshape.turn.up.left").font(.footnote).lineLimit(3)
                                }
                                .accessibilityLabel("Reply: \(text)")
                                .accessibilityIdentifier("watch-quick-reply-\(text)")
                            }
                        }
                        if card.canReply {
                            TextField("Reply", text: $reply)
                                .onSubmit {
                                    let text = reply.trimmingCharacters(in: .whitespacesAndNewlines)
                                    guard !text.isEmpty else { return }
                                    confirming = store.prepared(card.replyAction(text, origin: .watch))
                                    reply = ""
                                }
                                .accessibilityIdentifier("watch-reply")
                        }
                    }
                }
            }
            .navigationTitle(card.project ?? "Decision")
        } else {
            Text("This decision is no longer open.").font(.footnote).accessibilityIdentifier("watch-card-gone")
        }
    }
}

/// One question of a multi-question card: its choices, the recommendation,
/// and an answer for just this question.
struct WatchItemView: View {
    let cardId: String
    let itemId: String
    @Environment(WatchStore.self) private var store
    @State private var confirming: SupervisorDeviceAction?
    @State private var typed = ""

    var body: some View {
        Group {
            content
        }
        .sheet(item: $confirming) { action in
            WatchConfirmView(action: action) { confirming = nil }
        }
    }

    @ViewBuilder private var content: some View {
        if let card = store.snapshot?.cards.first(where: { $0.id == cardId }),
           let item = card.items.first(where: { $0.itemId == itemId }) {
            List {
                Text(item.question).font(.footnote)
                if let recommendation = item.recommendation {
                    Text("Recommended: \(recommendation)").font(.caption2).foregroundStyle(.green)
                }
                ForEach(item.choices, id: \.self) { choice in
                    Button(choice) { confirming = store.prepared(card.action(answering: item, with: choice, origin: .watch)) }
                }
                TextField("Answer", text: $typed).onSubmit {
                    let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !text.isEmpty else { return }
                    confirming = store.prepared(card.action(answering: item, with: text, origin: .watch))
                    typed = ""
                }
            }
        } else {
            Text("This question is no longer open.").font(.footnote)
        }
    }
}

/// The exact action and its exact target, before anything is sent; then
/// where it is, as the phone and hub report it.
struct WatchConfirmView: View {
    let action: SupervisorDeviceAction
    let onClose: () -> Void
    @Environment(WatchStore.self) private var store
    @State private var submitted = false

    var body: some View {
        let text = SupervisorActionConfirmation.text(for: action)
        ScrollView {
            VStack(alignment: .leading, spacing: 6) {
                Text(text.title).font(.headline)
                ForEach(text.lines, id: \.self) { Text($0).font(.caption2) }
                if !submitted, store.closedElsewhere(action) {
                    // Answered or closed on another device while this was
                    // open here: there is nothing to confirm any more.
                    Text("Answered or closed elsewhere. Nothing was sent.").font(.footnote)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("watch-confirm-status")
                    Button("Done", action: onClose)
                } else if submitted, let state = store.state(of: action.id) {
                    Text(state.statusText).font(.footnote)
                        .foregroundStyle(state.hubHasIt ? .green : (state.isFinal ? .red : .orange))
                        .accessibilityIdentifier("watch-confirm-status")
                    Button("Done", action: onClose)
                } else {
                    Button(text.confirmLabel) {
                        submitted = true
                        store.submit(action)
                    }
                    .tint(.green)
                    .accessibilityIdentifier("watch-confirm-send")
                    Button("Cancel", role: .cancel, action: onClose)
                }
            }
        }
        .accessibilityIdentifier("watch-confirm")
    }
}

/// Hold to talk: recording runs while the button is held. On release the
/// phone turns it into text; the owner sees the text and confirms before it
/// goes to the Supervisor chat (the same conversation as typed text).
struct WatchTalkView: View {
    @Environment(WatchStore.self) private var store
    @State private var holding = false
    @State private var typed = ""
    @State private var confirming: SupervisorDeviceAction?
    @State private var denied = false

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                Circle()
                    .fill(holding ? Color.red : Color.accentColor)
                    .frame(width: 96, height: 96)
                    .overlay(Image(systemName: holding ? "waveform" : "mic.fill").font(.title))
                    .gesture(
                        DragGesture(minimumDistance: 0)
                            .onChanged { _ in
                                guard !holding else { return }
                                holding = true
                                let hold = store.beginHold()
                                Task {
                                    if await store.startRecording(for: hold) == nil, holding {
                                        // Still holding: the microphone was refused.
                                        holding = false
                                        denied = true
                                    }
                                }
                            }
                            .onEnded { _ in
                                holding = false
                                store.stopRecording()
                            }
                    )
                    .accessibilityLabel(holding ? "Recording. Release to stop." : "Hold to talk to Supervisor")
                    .accessibilityIdentifier("watch-hold-to-talk")
                Text(holding ? "Release to stop" : "Hold to talk").font(.caption2)
                if denied { Text("Allow the microphone for OpenAGI in Settings.").font(.caption2).foregroundStyle(.red) }
                if let reply = store.lastReply {
                    VStack(alignment: .leading, spacing: 4) {
                        Label("Supervisor", systemImage: "binoculars.fill").font(.caption2).foregroundStyle(.secondary)
                        Text(reply.text).font(.footnote).accessibilityIdentifier("watch-reply-text")
                        HStack {
                            Button { store.speak(reply.text) } label: { Image(systemName: "speaker.wave.2.fill") }
                                .accessibilityLabel("Read the answer aloud")
                            Button { store.stopSpeaking() } label: { Image(systemName: "stop.fill") }
                                .accessibilityLabel("Stop reading")
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let id = store.lastRecording {
                    switch store.transcripts[id] {
                    case .waiting?: ProgressView("Turning it into text on your iPhone…").font(.caption2)
                    case let .ready(text)?:
                        Text("“\(text)”").font(.footnote).accessibilityIdentifier("watch-transcript")
                        Button("Review and send") { confirming = store.prepared(chat(text)) }
                            .accessibilityIdentifier("watch-transcript-send")
                        Button("Discard", role: .destructive) { store.discardTranscript(id) }
                    case let .failed(reason)?:
                        Text(reason).font(.caption2).foregroundStyle(.red)
                    default: EmptyView()
                    }
                }
                Toggle("Speak answers", isOn: Binding(get: { store.speakReplies }, set: { store.speakReplies = $0 }))
                    .font(.caption2)
                    .accessibilityIdentifier("watch-speak-replies")
                TextField("Or type / dictate", text: $typed)
                    .onSubmit {
                        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !text.isEmpty else { return }
                        confirming = store.prepared(chat(text))
                        typed = ""
                    }
                    .accessibilityIdentifier("watch-type")
            }
        }
        .navigationTitle("Supervisor")
        .sheet(item: $confirming) { action in
            WatchConfirmView(action: action) { confirming = nil }
        }
    }

    private func chat(_ text: String) -> SupervisorDeviceAction {
        SupervisorDeviceAction(id: SupervisorDeviceAction.newID(prefix: "watch"), kind: .chat(text: text),
                               target: SupervisorActionTarget(headline: "Supervisor chat"), label: "Send", origin: .watch)
    }
}

/// Every action confirmed on the Watch and where it is, newest first.
struct WatchOutboxView: View {
    @Environment(WatchStore.self) private var store

    var body: some View {
        List {
            ForEach(store.outbox.entries.reversed()) { entry in
                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.action.label).font(.footnote)
                    Text(entry.action.target.headline).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                    Text(entry.state.statusText).font(.caption2)
                        .foregroundStyle(entry.state.hubHasIt ? .green : (entry.state.isFinal ? .red : .orange))
                    if case .failed(_, false) = entry.state {
                        Button("Try again") { store.retry(entry.id) }
                    }
                }
                .accessibilityIdentifier("watch-outbox-\(entry.id)")
            }
        }
        .navigationTitle("Sent and queued")
    }
}

/// The catch-up on open: verified outcomes, what the Supervisor did, and the
/// decisions new or changed. Done marks it seen for every device.
struct WatchCatchUpView: View {
    let catchUp: SupervisorCatchUp
    /// The OpenAGI this catch-up came from: Done is recorded only there.
    var pairing: String? = nil
    @Environment(WatchStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            Text(catchUp.summary).font(.caption)
            if !catchUp.outcomes.isEmpty {
                Section("Finished") {
                    ForEach(catchUp.outcomes) { Text($0.goal).font(.footnote) }
                }
            }
            if !catchUp.actions.isEmpty {
                Section("Handled") {
                    ForEach(catchUp.actions) { Text($0.summary).font(.footnote) }
                }
            }
            if !catchUp.decisions.isEmpty {
                Section("Decide") {
                    ForEach(catchUp.decisions) { decision in
                        NavigationLink { WatchCardView(cardId: decision.cardId) } label: {
                            Text(decision.headline).font(.footnote)
                        }
                    }
                }
            }
            Button("Done") {
                store.markCatchUpSeen(catchUp, pairing: pairing)
                dismiss()
            }
            .accessibilityIdentifier("watch-catch-up-done")
        }
        .navigationTitle("Catch up")
        .accessibilityIdentifier("watch-catch-up")
    }
}
