import Foundation

enum OptimisticAgentMessageStatus: Equatable {
  case sending
  case queued(String?)
  case sent(String?)
  case failed(String)

  var isTerminal: Bool {
    switch self {
    case .sent, .queued: return true
    case .sending, .failed: return false
    }
  }

  var badgeLabel: String {
    switch self {
    case .sending: return "Sending…"
    case .queued: return "Queued"
    case .sent: return "Sent"
    case .failed: return "Not sent"
    }
  }

  var detailText: String? {
    switch self {
    case .sending: return nil
    case let .queued(detail): return detail
    case let .sent(detail): return detail
    case let .failed(detail): return detail
    }
  }
}

struct OptimisticAgentMessage: Identifiable, Equatable {
  let id: String
  let text: String
  let atISO: String
  let sentAt: Date
  let imageCount: Int
  var status: OptimisticAgentMessageStatus

  init(
    id: String = "opt-\(UUID().uuidString)",
    text: String,
    atISO: String = ISO8601DateFormatter().string(from: Date()),
    sentAt: Date = Date(),
    imageCount: Int = 0,
    status: OptimisticAgentMessageStatus = .sending
  ) {
    self.id = id
    self.text = text
    self.atISO = atISO
    self.sentAt = sentAt
    self.imageCount = imageCount
    self.status = status
  }
}

enum AgentChatOptimisticReconciler {
  static func normalize(_ raw: String) -> String {
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.lowercased().hasPrefix("[openagi supervisor]") {
      s = String(s.dropFirst("[openagi supervisor]".count)).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return s.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ").lowercased()
  }

  static func classifyNote(_ note: FleetNote) -> OptimisticAgentMessageStatus {
    if note.isError {
      return .failed(note.text)
    }
    let lower = note.text.lowercased()
    if lower.contains("queued") || lower.contains("held behind") || lower.contains("mid-turn") || lower.contains("when idle") {
      return .queued(note.text)
    }
    return .sent(note.text)
  }

  /// Drops optimistic messages that have now appeared in the hub's canonical transcript
  /// (matching owner text in the tail window, or superseded by a newer assistant turn).
  static func reconcile(
    _ pending: [OptimisticAgentMessage],
    against messages: [FleetConversationMessage],
    now: Date = Date()
  ) -> [OptimisticAgentMessage] {
    guard !pending.isEmpty else { return [] }
    let tail = messages.suffix(24)
    let tailUserTexts = Set(
      tail
        .filter { $0.isOwner || $0.role.lowercased() == "user" }
        .map { normalize($0.text) }
    )
    let latestAssistantDate: Date? = tail
      .filter { !$0.isOwner && $0.role.lowercased() == "assistant" }
      .compactMap { $0.at.flatMap(FleetWatching.parseDate) }
      .max()

    return pending.filter { item in
      let norm = normalize(item.text)
      switch item.status {
      case .sending, .failed:
        return true
      case .queued, .sent:
        if !norm.isEmpty && tailUserTexts.contains(norm) {
          return false
        }
        // If an assistant reply arrived strictly after this message was sent and we've
        // already waited long enough for the hub transcript to settle, retire it.
        if case .sent = item.status,
           let replyAt = latestAssistantDate,
           replyAt > item.sentAt.addingTimeInterval(2),
           now.timeIntervalSince(item.sentAt) > 15 {
          return false
        }
        // Hard safety TTL so stale optimistic pills never linger forever.
        if now.timeIntervalSince(item.sentAt) > 600 {
          return false
        }
        return true
      }
    }
  }

  static func pollIntervalSeconds(
    isRunning: Bool,
    hasPendingOptimistic: Bool,
    isSendBusy: Bool,
    lastSendAt: Date?,
    now: Date = Date()
  ) -> Double {
    if isRunning || hasPendingOptimistic || isSendBusy {
      return 3.0
    }
    if let lastSendAt, now.timeIntervalSince(lastSendAt) < 90 {
      return 3.0
    }
    return 15.0
  }
}
