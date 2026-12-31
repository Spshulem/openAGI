import Foundation
import SupervisorChannelsKit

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
