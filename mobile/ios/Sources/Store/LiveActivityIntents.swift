#if os(iOS) && canImport(ActivityKit) && canImport(AppIntents)
import ActivityKit
import AppIntents
import Foundation

/// Safe 1-tap background action triggered directly from the Lock Screen /
/// Dynamic Island Live Activity. Never handles Hard Red Line ops (merge,
/// deploy, delete, push, email, billing).
public struct LiveActivityQuickActIntent: LiveActivityIntent {
    public static let title: LocalizedStringResource = "Respond to agent request"
    public static let openAppWhenRun: Bool = false

    @Parameter(title: "Card ID")
    public var cardId: String

    @Parameter(title: "Question ID")
    public var questionId: String?

    @Parameter(title: "Operation")
    public var op: String

    @Parameter(title: "Value")
    public var value: String

    public init() {
        self.cardId = ""
        self.questionId = nil
        self.op = "dismiss"
        self.value = "dismiss"
    }

    public init(cardId: String, questionId: String? = nil, op: String, value: String) {
        self.cardId = cardId
        self.questionId = questionId
        self.op = op
        self.value = value
    }

    public func perform() async throws -> some IntentResult {
        let safeOps: Set<String> = ["dismiss", "defer", "later", "nudge", "retry", "fix_ci", "primary", "answer"]
        let cleanOp = op.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard safeOps.contains(cleanOp),
              let credentials = Credentials.load() else {
            return .result()
        }

        let targetURL: URL
        let payload: [String: Any]
        if !cardId.isEmpty {
            targetURL = credentials.server.appending(path: "fleet/api/cards/\(cardId)/act")
            payload = [
                "op": cleanOp,
                "value": value,
                "confirmed": true
            ]
        } else if let questionId, !questionId.isEmpty, cleanOp == "dismiss" {
            targetURL = credentials.server.appending(path: "fleet/api/questions/\(questionId)")
            payload = ["dismiss": true]
        } else {
            return .result()
        }

        var request = URLRequest(url: targetURL)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(credentials.token)", forHTTPHeaderField: "Authorization")
        request.setValue(credentials.nodeID, forHTTPHeaderField: "X-OpenAGI-Node-ID")
        request.setValue("openagi-ios", forHTTPHeaderField: "X-OpenAGI-Client")
        request.httpBody = try? JSONSerialization.data(withJSONObject: payload)

        guard let (_, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode) else {
            return .result()
        }

        await Self.removeActedRowLocally(cardId: cardId, questionId: questionId)
        return .result()
    }

    private static func removeActedRowLocally(cardId: String, questionId: String?) async {
        guard let key = PushKeyStore.load() else { return }
        for activity in Activity<SupervisorActivityAttributes>.activities {
            guard var plaintext = SupervisorActivityPlaintext.open(sealed: activity.content.state.sealed, key: key) else {
                continue
            }
            let beforeCount = plaintext.rows.count
            plaintext.rows.removeAll { row in
                (!cardId.isEmpty && row.cardId == cardId)
                    || (questionId != nil && !questionId!.isEmpty && row.questionId == questionId)
            }
            if plaintext.rows.count < beforeCount && plaintext.counts.you > 0 {
                plaintext.counts.you = max(0, plaintext.counts.you - 1)
            }
            plaintext.topQuestionId = plaintext.rows.first?.questionId
            plaintext.topThreadKey = plaintext.rows.first?.key
            plaintext.at = ISO8601DateFormatter().string(from: Date())
            if let data = try? JSONEncoder().encode(plaintext),
               let sealed = try? PushEnvelope.seal(data, key: key, kind: .activity) {
                let updated = ActivityContent(
                    state: SupervisorActivityAttributes.ContentState(sealed: sealed),
                    staleDate: activity.content.staleDate
                )
                await activity.update(updated)
            }
        }
    }
}

/// Cycles the spotlighted Live Activity card to the next queued session or decision.
public struct LiveActivityNextItemIntent: LiveActivityIntent {
    public static let title: LocalizedStringResource = "Next agent item"
    public static let openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult {
        guard let key = PushKeyStore.load() else { return .result() }
        for activity in Activity<SupervisorActivityAttributes>.activities {
            guard var plaintext = SupervisorActivityPlaintext.open(sealed: activity.content.state.sealed, key: key),
                  plaintext.rows.count > 1 else {
                continue
            }
            let first = plaintext.rows.removeFirst()
            plaintext.rows.append(first)
            plaintext.topQuestionId = plaintext.rows.first?.questionId
            plaintext.topThreadKey = plaintext.rows.first?.key
            if let data = try? JSONEncoder().encode(plaintext),
               let sealed = try? PushEnvelope.seal(data, key: key, kind: .activity) {
                let updated = ActivityContent(
                    state: SupervisorActivityAttributes.ContentState(sealed: sealed),
                    staleDate: activity.content.staleDate
                )
                await activity.update(updated)
            }
        }
        return .result()
    }
}
#endif
