import SupervisorChannelsKit
import SwiftUI

/// Only a GET response can supply these options. Never decode them from a
/// cached card, or replace the SHA the owner saw with a later one.
struct LiveMergeOptions: Decodable, Equatable, Sendable {
    enum Mode: String, Decodable, Sendable { case merge, admin = "admin_merge" }
    let mode: Mode?
    let prRef: String?
    let headSha: String?
    let baseRef: String?
    let detail: String?

    func expected(for card: SupervisorCard) -> [String: Any]? {
        guard card.usesLiveMerge, let mode, let prRef, prRef == card.prRef,
              let headSha, [40, 64].contains(headSha.count), headSha.allSatisfy(\.isHexDigit),
              headSha.hasPrefix(card.headSha ?? ""), let baseRef, !baseRef.isEmpty else { return nil }
        var target = SupervisorActionTarget(cardId: card.id, revision: card.revision, headline: card.headline,
                                            prRef: prRef, headSha: headSha).expected
        target["prRef"] = prRef
        target["baseRef"] = baseRef
        target[mode == .admin ? "reviewWaiver" : "ordinaryOnly"] = true
        return target
    }
}

extension SupervisorCard {
    var usesLiveMerge: Bool {
        mergeCandidate && prRef != nil && kind != "completed" && !hasQuestionWalkthrough
    }

    func replacesMerge(_ label: String) -> Bool {
        guard usesLiveMerge else { return false }
        let key = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return ["merge", "merge now", "merge pr", "merge it", "ship", "ship it", "admin merge",
                "merge (admin)", "merge (admin)…", "admin-merge", "merged"].contains(key)
    }

    func replacesMerge(_ action: SupervisorCardAction) -> Bool {
        usesLiveMerge && (SupervisorFormat.mergeOps.contains(action.op) || action.op == "admin_merge"
            || action.adminBypass || replacesMerge(action.label) || replacesMerge(action.value ?? ""))
    }
}

/// One control and one inline outcome on every iPhone decision surface.
/// The existing /act endpoint rechecks the exact target on submission.
struct LiveMergeControl: View {
    @Environment(AppModel.self) private var model
    let card: SupervisorCard
    let busy: Bool

    @State private var options: LiveMergeOptions?
    @State private var preview: LiveMergeOptions?
    @State private var pending: LiveMergeOptions?
    @State private var checking = true
    @State private var feedback: SupervisorFormat.Note?
    @State private var refreshID = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if checking {
                ProgressView("Checking PR…").controlSize(.small)
            } else if let options, options.expected(for: card) != nil {
                FlowLayout(spacing: 8) {
                    Button(options.mode == .merge ? "Merge" : "Merge (Admin)…", systemImage: "arrow.triangle.merge") {
                        if options.mode == .admin { preview = options; refreshID += 1 }
                        else { Task { await submit(options) } }
                    }
                    .buttonStyle(.borderedProminent)
                    if options.mode == .merge, let deploy = card.extraActions.first(where: { $0.op == "merge_and_deploy" }) {
                        Button(deploy.label) { Task { await submit(options, op: deploy.op) } }.buttonStyle(.bordered)
                    }
                }
                HStack {
                    Text(options.mode == .admin ? "Waives only the required review" : "Checks passed · \(String((options.headSha ?? "").prefix(7)))")
                        .foregroundStyle(.secondary)
                    Button("Refresh PR") { feedback = nil; refreshID += 1 }.buttonStyle(.borderless)
                }
                .font(.caption)
            } else {
                if feedback == nil {
                    Text(options?.detail ?? "Couldn’t verify this PR.").font(.footnote)
                }
                Button("Refresh PR") { feedback = nil; refreshID += 1 }.buttonStyle(.bordered)
            }
            if let feedback {
                Text(feedback.text).font(.footnote).foregroundStyle(feedback.isAlert ? Theme.alert : Theme.muted)
            }
        }
        .disabled(busy || model.mergingCardIDs.contains(card.id))
        .onChange(of: card.headSha) { _, _ in feedback = nil }
        .task(id: [card.id, card.revision, card.prRef, card.headSha, card.ciState, card.mergeState, String(refreshID)]) {
            pending = nil
            let requested = preview
            preview = nil
            checking = true
            let fresh = try? await model.client.fleetMergeOptions(id: card.id)
            guard !Task.isCancelled else { return }
            options = fresh
            checking = false
            if let requested {
                feedback = nil
                if let fresh, fresh.expected(for: card) != nil {
                    if fresh.mode == .merge {
                        feedback = .init(text: "Review is no longer blocking this PR. Choose Merge to continue.", isAlert: false)
                    } else if requested == fresh {
                        pending = fresh
                    } else {
                        feedback = .init(text: "The PR changed. Review its current target before merging.", isAlert: true)
                    }
                }
            }
        }
        .alert("Confirm Admin Merge", isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
               presenting: pending) { target in
            Button("Cancel", role: .cancel) { refreshID += 1 }
            Button("Merge (Admin)", role: .destructive) { Task { await submit(target) } }
        } message: { target in
            Text("Merge \(target.prRef ?? "") at \(target.headSha ?? "") into \(target.baseRef ?? "")? This waives only the required review. If it’s no longer needed, Merge will run without a waiver.")
        }
    }

    private func submit(_ target: LiveMergeOptions, op: String = "merge") async {
        guard let expected = target.expected(for: card), model.mergingCardIDs.insert(card.id).inserted else { return }
        defer { model.mergingCardIDs.remove(card.id) }
        feedback = .init(text: "Checking the PR before merging…", isAlert: false)
        do {
            let result = try await model.client.fleetActCard(
                id: card.id, op: op, value: target.prRef, confirmed: target.mode == .admin,
                idempotencyKey: SupervisorDeviceAction.newID(prefix: "ios"), expected: expected)
            feedback = SupervisorFormat.cardActNote(result)
            if let fresh = result.state { model.acceptFleetState(fresh) }
            else { await model.refreshFleet(force: true) }
            model.bumpFleetGeneration()
        } catch let refusal as FleetCardActRefusal {
            if let fresh = refusal.state { model.acceptFleetState(fresh) }
            feedback = SupervisorFormat.refusalNote(refusal, op: op)
        } catch {
            feedback = .init(text: "Couldn’t confirm the result. Check the PR before trying again.", isAlert: true)
        }
        refreshID += 1
    }
}
