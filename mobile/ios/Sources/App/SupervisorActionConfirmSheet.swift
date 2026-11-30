import SupervisorChannelsKit
import SwiftUI

/// A notification button or reply, confirmed before anything is sent. It
/// loads the card as it stands now: an answered or resolved one says so and
/// sends nothing, and a changed one shows the current decision. Sending goes
/// through the one card route, once (SupervisorActionCenter).
struct SupervisorActionConfirmSheet: View {
    let pending: SupervisorAnswerAction
    let onClose: () -> Void

    @Environment(AppModel.self) private var model
    @State private var phase: Phase = .loading
    @State private var sentID: String?

    private enum Phase: Equatable {
        case loading
        case ready(SupervisorDeviceAction)
        case nothingToSend(String)
        case failed(String)
    }

    var body: some View {
        NavigationStack {
            Group {
                switch phase {
                case .loading:
                    ProgressView("Checking the decision…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                case let .nothingToSend(text):
                    message(text, symbol: "checkmark.circle", id: "confirm-nothing-to-send")
                case let .failed(text):
                    message(text, symbol: "exclamationmark.triangle", id: "confirm-load-failed")
                case let .ready(action):
                    confirmation(action)
                }
            }
            .navigationTitle("Confirm")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(sentID == nil ? "Cancel" : "Done", action: onClose)
                        .accessibilityIdentifier("confirm-close")
                }
            }
        }
        .task { await load() }
    }

    @ViewBuilder
    private func confirmation(_ action: SupervisorDeviceAction) -> some View {
        let text = SupervisorActionConfirmation.text(for: action)
        let state = sentID.flatMap { SupervisorActionCenter.shared.state(of: $0) }
        List {
            Section {
                Text(text.title).font(.headline)
                ForEach(text.lines, id: \.self) { Text($0).font(.subheadline) }
            }
            .accessibilityIdentifier("confirm-summary")
            Section {
                if let state {
                    Label(state.statusText, systemImage: state.hubHasIt ? "checkmark.circle" : (state.isFinal ? "xmark.circle" : "clock"))
                        .accessibilityIdentifier("confirm-status")
                } else {
                    Button(text.confirmLabel) {
                        sentID = action.id
                        SupervisorActionCenter.shared.submit(action)
                    }
                    .font(.headline)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .accessibilityIdentifier("confirm-send")
                }
            }
        }
    }

    private func message(_ text: String, symbol: String, id: String) -> some View {
        VStack(spacing: 12) {
            Image(systemName: symbol).font(.largeTitle).foregroundStyle(.secondary)
            Text(text).multilineTextAlignment(.center)
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(id)
    }

    private var questionID: String {
        switch pending {
        case let .answer(id, _), let .reply(id, _), let .dismiss(id): return id
        case .open: return ""
        }
    }

    private func load() async {
        let state: FleetState
        do { state = try await model.client.fleetState() } catch {
            phase = .failed("Can't reach OpenAGI to check this decision. Nothing was sent. Try again when you're connected.")
            return
        }
        let id = questionID
        guard let card = SupervisorFormat.resolvedCards(state).first(where: { $0.id == id || $0.questionId == id }) else {
            phase = .nothingToSend("This decision was already answered or resolved. Nothing to send.")
            return
        }
        let watchCard = SupervisorWatchCards.card(card)
        switch pending {
        case let .answer(_, answer):
            // Exact value or label first (two answers may differ only in
            // case); the looser match only when it names one choice.
            let wanted = DecisionContract.normalized(answer)
            let loose = watchCard.choices.filter { DecisionContract.normalized($0.label) == wanted || DecisionContract.normalized($0.value) == wanted }
            if let choice = watchCard.choice(forAnswer: answer) ?? (loose.count == 1 ? loose[0] : nil) {
                phase = .ready(watchCard.action(for: choice, origin: .notification))
            } else if card.questionItems.count >= 2 {
                phase = .nothingToSend("This decision has several questions now. Open it to answer them one at a time.")
            } else {
                phase = .ready(SupervisorDeviceAction(kind: .card(op: "answer", value: answer), target: watchCard.target(),
                                                      label: "Answer: \(answer)", origin: .notification))
            }
        case let .reply(_, text):
            phase = .ready(watchCard.replyAction(text, origin: .notification))
        case .dismiss:
            phase = .ready(SupervisorDeviceAction(kind: .card(op: "dismiss", value: "dismiss"), target: watchCard.target(),
                                                  label: "Dismiss", origin: .notification))
        case .open:
            onClose()
        }
    }
}

/// "Since you last looked": verified outcomes, what the Supervisor did, and
/// decisions new or changed. Seen is recorded when it is closed, for every
/// device.
struct SupervisorCatchUpView: View {
    let catchUp: SupervisorCatchUp
    let onClose: () -> Void

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(catchUp.summary).font(.subheadline)
                    if catchUp.outcomesUnavailable == true {
                        Text("Finished work couldn't be checked just now; it will show next time.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    if catchUp.actionsUnavailable == true {
                        Text("What Supervisor did couldn't be checked just now; it will show next time.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
                if !catchUp.outcomes.isEmpty {
                    Section("Finished and verified") {
                        ForEach(catchUp.outcomes) { outcome in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(outcome.goal).font(.body)
                                Text([outcome.prRef, outcome.verifiedBy == "owner" ? "confirmed by you" : "verified"].compactMap { $0 }.joined(separator: " · "))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                if !catchUp.actions.isEmpty {
                    Section("Handled by Supervisor") {
                        ForEach(catchUp.actions) { action in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(action.summary)
                                if let label = action.label { Text(label).font(.caption).foregroundStyle(.secondary) }
                            }
                        }
                    }
                }
                if !catchUp.decisions.isEmpty {
                    Section("Needs your decision") {
                        ForEach(catchUp.decisions) { decision in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(decision.headline)
                                Text([decision.project, decision.prRef, decision.openItems.map { "\($0) questions open" }]
                                    .compactMap { $0 }.joined(separator: " · "))
                                    .font(.caption).foregroundStyle(.secondary)
                                if !decision.choices.isEmpty {
                                    Text("Choices: " + decision.choices.joined(separator: " / ")).font(.caption)
                                }
                            }
                        }
                    }
                }
                if catchUp.unchangedDecisions > 0 {
                    Section {
                        Text("\(catchUp.unchangedDecisions) decision\(catchUp.unchangedDecisions == 1 ? "" : "s") unchanged since you last looked.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            .accessibilityIdentifier("supervisor-catch-up")
            .navigationTitle("Since you last looked")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onClose).accessibilityIdentifier("catch-up-done")
                }
            }
        }
    }
}
