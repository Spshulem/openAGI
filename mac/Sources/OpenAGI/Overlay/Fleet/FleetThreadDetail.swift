import Foundation

// One thread, expanded: GET /fleet/api/threads/:key, and the owner's Push
// now, Mute and Unmute of it (src/fleet/routes.js). Same version-skew rules
// as FleetModels: a field this build can't read costs that field.

/// Decodes `T`, or nothing at all.
private struct LossyValue<T: Decodable>: Decodable {
  let value: T?
  init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

/// A PR's checks: "success", "failure", "pending", with the check names.
struct FleetCI: Decodable, Equatable {
  let state: String?
  let failing: [String]
  let pending: [String]

  enum CodingKeys: String, CodingKey { case state, failing, pending }

  init(state: String?, failing: [String] = [], pending: [String] = []) {
    self.state = state
    self.failing = failing
    self.pending = pending
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    state = try? c.decodeIfPresent(String.self, forKey: .state)
    failing = ((try? c.decodeIfPresent([LossyValue<String>].self, forKey: .failing)) ?? []).compactMap { $0.value }
    pending = ((try? c.decodeIfPresent([LossyValue<String>].self, forKey: .pending)) ?? []).compactMap { $0.value }
  }
}

/// A thread's PR as the last scan read it. A PR named in the chat but never
/// read has only `ref`.
struct FleetPR: Decodable, Equatable {
  let ref: String?
  let url: String?
  let state: String?
  let title: String?
  let ci: FleetCI?
  let unresolvedThreads: Int?
  let mergeState: String?

  enum CodingKeys: String, CodingKey { case ref, url, state, title, ci, unresolvedThreads, mergeState }

  init(ref: String?, url: String? = nil, state: String? = nil, title: String? = nil, ci: FleetCI? = nil,
       unresolvedThreads: Int? = nil, mergeState: String? = nil) {
    self.ref = ref
    self.url = url
    self.state = state
    self.title = title
    self.ci = ci
    self.unresolvedThreads = unresolvedThreads
    self.mergeState = mergeState
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    ref = try? c.decodeIfPresent(String.self, forKey: .ref)
    url = try? c.decodeIfPresent(String.self, forKey: .url)
    state = try? c.decodeIfPresent(String.self, forKey: .state)
    title = try? c.decodeIfPresent(String.self, forKey: .title)
    ci = try? c.decodeIfPresent(FleetCI.self, forKey: .ci)
    unresolvedThreads = try? c.decodeIfPresent(Int.self, forKey: .unresolvedThreads)
    mergeState = try? c.decodeIfPresent(String.self, forKey: .mergeState)
  }
}

/// The supervisor's next step for a thread, and why. `message`: the words a
/// nudge would send, which is what Push now sends.
struct FleetDecision: Decodable, Equatable {
  let action: String?
  let playbook: String?
  let reason: String?
  let notBefore: String?
  let message: String?

  enum CodingKeys: String, CodingKey { case action, playbook, reason, notBefore, message }

  init(action: String?, playbook: String? = nil, reason: String? = nil, notBefore: String? = nil, message: String? = nil) {
    self.action = action
    self.playbook = playbook
    self.reason = reason
    self.notBefore = notBefore
    self.message = message
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    action = try? c.decodeIfPresent(String.self, forKey: .action)
    playbook = try? c.decodeIfPresent(String.self, forKey: .playbook)
    reason = try? c.decodeIfPresent(String.self, forKey: .reason)
    notBefore = try? c.decodeIfPresent(String.self, forKey: .notBefore)
    message = try? c.decodeIfPresent(String.self, forKey: .message)
  }
}

/// One message of a thread's recent chat (src/fleet/conversation.js).
/// `text` is required: a message without words shows nothing.
struct FleetConversationMessage: Decodable, Equatable, Identifiable {
  let id: String
  let seq: Int?
  /// "user" (the owner) or "assistant" (the agent).
  let role: String
  let text: String
  let at: String?
  let actor: String?

  enum CodingKeys: String, CodingKey { case id, seq, role, text, at, actor }

  init(id: String, role: String, text: String, at: String? = nil, actor: String? = nil, seq: Int? = nil) {
    self.id = id
    self.seq = seq
    self.role = role
    self.text = text
    self.at = at
    self.actor = actor
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let raw = try c.decode(String.self, forKey: .text).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .text, in: c, debugDescription: "empty text")
    }
    text = raw
    role = (try? c.decodeIfPresent(String.self, forKey: .role)) ?? "assistant"
    at = try? c.decodeIfPresent(String.self, forKey: .at)
    actor = try? c.decodeIfPresent(String.self, forKey: .actor)
    seq = try? c.decodeIfPresent(Int.self, forKey: .seq)
    // A hub without ids: the list index stands in (FleetConversation).
    id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
  }

  var isOwner: Bool { role == "user" }
  var speaker: String { isOwner ? "You" : "Agent" }
  var displaySpeaker: String {
    if let clean = actor?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty {
      return clean
    }
    return speaker
  }
}

/// A thread's recent chat, oldest first. `unavailableReason`: why the hub
/// could only read the last exchange (or nothing).
struct FleetConversation: Decodable, Equatable {
  let messages: [FleetConversationMessage]
  let truncated: Bool
  let unavailableReason: String?
  /// Progressive transcript pagination metadata from newer hubs (optional for backwards compatibility).
  let hasOlder: Bool?
  let oldestMessageId: String?
  let totalCount: Int?

  enum CodingKeys: String, CodingKey {
    case messages, truncated, unavailableReason, hasOlder, oldestMessageId, totalCount
  }

  init(messages: [FleetConversationMessage], truncated: Bool = false, unavailableReason: String? = nil,
       hasOlder: Bool? = nil, oldestMessageId: String? = nil, totalCount: Int? = nil) {
    self.messages = messages
    self.truncated = truncated
    self.unavailableReason = unavailableReason
    self.hasOlder = hasOlder
    self.oldestMessageId = oldestMessageId
    self.totalCount = totalCount
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let raw = ((try? c.decodeIfPresent([LossyValue<FleetConversationMessage>].self, forKey: .messages)) ?? [])
    // Deterministic fallback IDs when a hub omits ids or sends duplicates,
    // so SwiftUI row identity and pagination merging stay stable across polls.
    var seen = Set<String>()
    var fallbackCounts: [String: Int] = [:]
    messages = raw.compactMap { item in
      guard let message = item.value else { return nil }
      let id: String
      if !message.id.isEmpty, !seen.contains(message.id) {
        id = message.id
      } else {
        let baseKey = Self.stableFallbackID(role: message.role, at: message.at, text: message.text, occurrence: 0)
        var occ = fallbackCounts[baseKey, default: 0]
        var candidate = Self.stableFallbackID(role: message.role, at: message.at, text: message.text, occurrence: occ)
        while seen.contains(candidate) {
          occ += 1
          candidate = Self.stableFallbackID(role: message.role, at: message.at, text: message.text, occurrence: occ)
        }
        fallbackCounts[baseKey] = occ + 1
        id = candidate
      }
      seen.insert(id)
      return FleetConversationMessage(id: id, role: message.role, text: message.text, at: message.at, actor: message.actor)
    }
    truncated = (try? c.decodeIfPresent(Bool.self, forKey: .truncated)) ?? false
    let reason = (try? c.decodeIfPresent(String.self, forKey: .unavailableReason))?.trimmingCharacters(in: .whitespacesAndNewlines)
    unavailableReason = (reason?.isEmpty ?? true) ? nil : reason
    hasOlder = try? c.decodeIfPresent(Bool.self, forKey: .hasOlder)
    let rawOldest = (try? c.decodeIfPresent(String.self, forKey: .oldestMessageId))?.trimmingCharacters(in: .whitespacesAndNewlines)
    oldestMessageId = (rawOldest?.isEmpty ?? true) ? nil : rawOldest
    totalCount = try? c.decodeIfPresent(Int.self, forKey: .totalCount)
  }

  /// Deterministic FNV-1a 64-bit content/timestamp fallback ID so row identity
  /// remains stable across polls, refreshes, and prepended history pages.
  static func stableFallbackID(role: String, at: String?, text: String, occurrence: Int = 0) -> String {
    var hash: UInt64 = 14695981039346656037
    for byte in text.utf8 {
      hash ^= UInt64(byte)
      hash &*= 1099511628211
    }
    let stableHash = String(hash, radix: 16)
    let base = "\(role)|\(at ?? "")|\(stableHash)"
    return occurrence == 0 ? base : "\(base)#\(occurrence)"
  }

  /// Prepends an older page of messages in front of `self`, deduplicating by `id`
  /// while preserving chronological order.
  func prepending(_ older: FleetConversation) -> FleetConversation {
    var seen = Set<String>()
    var merged: [FleetConversationMessage] = []
    merged.reserveCapacity(older.messages.count + messages.count)
    for msg in older.messages {
      if seen.insert(msg.id).inserted {
        merged.append(msg)
      }
    }
    for msg in messages {
      if seen.insert(msg.id).inserted {
        merged.append(msg)
      }
    }
    let addedAny = merged.count > messages.count
    let resolvedHasOlder: Bool?
    if !addedAny {
      resolvedHasOlder = false
    } else if let olderHasOlder = older.hasOlder {
      resolvedHasOlder = olderHasOlder
    } else {
      resolvedHasOlder = older.truncated
    }
    let resolvedOldest = older.oldestMessageId ?? merged.first?.id
    let resolvedTotal = older.totalCount ?? totalCount
    return FleetConversation(
      messages: merged,
      truncated: resolvedHasOlder ?? false,
      unavailableReason: unavailableReason ?? older.unavailableReason,
      hasOlder: resolvedHasOlder,
      oldestMessageId: resolvedOldest,
      totalCount: resolvedTotal
    )
  }

  /// Preserves previously loaded older messages when a fresh latest-page fetch arrives.
  func mergingRefresh(_ fresh: FleetConversation) -> FleetConversation {
    func receipt(_ message: FleetConversationMessage) -> Bool {
      message.id.hasPrefix("coding-queue:") || message.id.hasPrefix("queued:")
    }
    guard let firstFresh = fresh.messages.first(where: { !receipt($0) }),
          !firstFresh.id.hasPrefix("#"),
          let splitIndex = messages.firstIndex(where: { $0.id == firstFresh.id }),
          splitIndex > 0 else {
      return fresh
    }
    let olderPrefix = Array(messages[..<splitIndex])
    var seen = Set<String>()
    var merged: [FleetConversationMessage] = []
    merged.reserveCapacity(olderPrefix.count + fresh.messages.count)
    for msg in olderPrefix where !receipt(msg) && seen.insert(msg.id).inserted {
      merged.append(msg)
    }
    for msg in fresh.messages where seen.insert(msg.id).inserted {
      merged.append(msg)
    }
    let resolvedHasOlder = hasOlder ?? fresh.hasOlder
    let resolvedOldest = oldestMessageId ?? merged.first?.id
    let resolvedTotal = fresh.totalCount ?? totalCount
    return FleetConversation(
      messages: merged,
      truncated: resolvedHasOlder ?? truncated,
      unavailableReason: fresh.unavailableReason,
      hasOlder: resolvedHasOlder,
      oldestMessageId: resolvedOldest,
      totalCount: resolvedTotal
    )
  }
}

/// GET /fleet/api/threads/:key -> { thread }, trimmed to what the expanded
/// row shows. Only `key` is required.
struct FleetThreadDetail: Decodable, Equatable {
  let key: String
  let title: String?
  let workspace: String?
  let branch: String?
  let agentStatus: String?
  let reason: String?
  let blockers: [String]
  /// The agent's last message: its last 1200 characters, secrets redacted.
  let lastAgentText: String?
  let lastAgentAt: String?
  let lastOwnerAt: String?
  let pr: FleetPR?
  let watch: FleetWatch?
  let decision: FleetDecision?
  let pushPreview: FleetDecision?
  let muted: String?
  let openChat: FleetOpenChat?
  let scannedAt: String?
  /// The recent chat. Nil from a hub before it (PR #248).
  var conversation: FleetConversation? = nil

  enum CodingKeys: String, CodingKey {
    case key, title, workspace, branch, agentStatus, reason, blockers, lastAgentMessage, lastOwnerAt, pr, watch, decision, pushPreview, muted, openChat, scannedAt, conversation
  }
  private enum MessageKeys: String, CodingKey { case text, at }
  private enum Envelope: String, CodingKey { case thread }

  init(key: String, title: String? = nil, workspace: String? = nil, branch: String? = nil, agentStatus: String? = nil,
       reason: String? = nil, blockers: [String] = [], lastAgentText: String? = nil, lastAgentAt: String? = nil,
       lastOwnerAt: String? = nil, pr: FleetPR? = nil, watch: FleetWatch? = nil, decision: FleetDecision? = nil,
       muted: String? = nil, openChat: FleetOpenChat? = nil, scannedAt: String? = nil, pushPreview: FleetDecision? = nil,
       conversation: FleetConversation? = nil) {
    self.conversation = conversation
    self.key = key
    self.title = title
    self.workspace = workspace
    self.branch = branch
    self.agentStatus = agentStatus
    self.reason = reason
    self.blockers = blockers
    self.lastAgentText = lastAgentText
    self.lastAgentAt = lastAgentAt
    self.lastOwnerAt = lastOwnerAt
    self.pr = pr
    self.watch = watch
    self.decision = decision
    self.pushPreview = pushPreview
    self.muted = muted
    self.openChat = openChat
    self.scannedAt = scannedAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    key = try c.decode(String.self, forKey: .key)
    title = try? c.decodeIfPresent(String.self, forKey: .title)
    workspace = try? c.decodeIfPresent(String.self, forKey: .workspace)
    branch = try? c.decodeIfPresent(String.self, forKey: .branch)
    agentStatus = try? c.decodeIfPresent(String.self, forKey: .agentStatus)
    reason = try? c.decodeIfPresent(String.self, forKey: .reason)
    blockers = ((try? c.decodeIfPresent([LossyValue<String>].self, forKey: .blockers)) ?? []).compactMap { $0.value }
    let message = try? c.nestedContainer(keyedBy: MessageKeys.self, forKey: .lastAgentMessage)
    lastAgentText = (try? message?.decodeIfPresent(String.self, forKey: .text)) ?? nil
    lastAgentAt = (try? message?.decodeIfPresent(String.self, forKey: .at)) ?? nil
    lastOwnerAt = try? c.decodeIfPresent(String.self, forKey: .lastOwnerAt)
    pr = try? c.decodeIfPresent(FleetPR.self, forKey: .pr)
    watch = try? c.decodeIfPresent(FleetWatch.self, forKey: .watch)
    decision = try? c.decodeIfPresent(FleetDecision.self, forKey: .decision)
    pushPreview = try? c.decodeIfPresent(FleetDecision.self, forKey: .pushPreview)
    muted = try? c.decodeIfPresent(String.self, forKey: .muted)
    openChat = try? c.decodeIfPresent(FleetOpenChat.self, forKey: .openChat)
    scannedAt = try? c.decodeIfPresent(String.self, forKey: .scannedAt)
    conversation = try? c.decodeIfPresent(FleetConversation.self, forKey: .conversation)
  }

  /// The route's `{ thread }` body.
  static func decodeResponse(_ data: Data) -> FleetThreadDetail? {
    struct Body: Decodable { let thread: FleetThreadDetail }
    return (try? JSONDecoder().decode(Body.self, from: data))?.thread
  }
}

/// POST /fleet/api/threads/:key/push -> { delivery, action, state }, and
/// /mute, /unmute -> { muted, state }.
struct FleetThreadActionResponse: Decodable {
  let delivery: FleetDelivery?
  let muted: String?
  let state: FleetState?

  enum CodingKeys: String, CodingKey { case delivery, muted, state }

  init(delivery: FleetDelivery?, muted: String? = nil, state: FleetState? = nil) {
    self.delivery = delivery
    self.muted = muted
    self.state = state
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    delivery = try? c.decodeIfPresent(FleetDelivery.self, forKey: .delivery)
    muted = try? c.decodeIfPresent(String.self, forKey: .muted)
    state = try? c.decodeIfPresent(FleetState.self, forKey: .state)
  }
}

/// The expanded row's lines. The state's row is the live one (its watch is
/// regrouped on every read); the detail adds the agent's longer, redacted
/// last message and the owner's last word, and stands in for a thread the
/// row list doesn't have. Pure, unit-tested.
struct FleetThreadSummary: Equatable {
  /// The agent's last message, an excerpt.
  let excerpt: String?
  /// "2h ago".
  let excerptAge: String?
  /// "repo#12 · open · CI failing: lint, test · 2 unresolved".
  let prLine: String?
  let prLink: URL?
  /// "Waits on CI for 23m", "Waits on your answer for 8h".
  let waitLine: String?
  /// "Next: nudge. CI failing on #12", "Next: wait until 14:05. cooldown".
  let nextLine: String?
  /// The words Push now would send.
  let pushMessage: String?
  /// "Muted until 3:00 PM".
  let mutedLine: String?
  let muted: Bool
  /// "You last wrote 3h ago".
  let ownerLine: String?

  static let excerptMax = 600

  init(thread: FleetThread?, detail: FleetThreadDetail?, now: Date = Date()) {
    // The detail carries the longer excerpt.
    let rowAt = thread?.lastAgentAt.flatMap(FleetWatching.parseDate)
    let detailAt = detail?.lastAgentAt.flatMap(FleetWatching.parseDate)
    let newerRow = rowAt.map { rowTime in detailAt.map { rowTime > $0 } ?? true } ?? false
    let text = (newerRow ? thread?.lastAgentText : detail?.lastAgentText ?? thread?.lastAgentText)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    excerpt = text.isEmpty ? nil : Self.tail(text, Self.excerptMax)
    excerptAge = excerpt == nil ? nil : (newerRow ? thread?.lastAgentAt : detail?.lastAgentAt ?? thread?.lastAgentAt).flatMap(FleetWatching.parseDate).map { Self.ago($0, now: now) }

    let row = thread ?? detail.map { FleetThread(key: $0.key, prRef: $0.pr?.ref, prURL: $0.pr?.url, watch: $0.watch) }
    let pr = thread?.pr ?? detail?.pr
    prLine = pr.flatMap { Self.prLine($0, shortRef: row?.prShortRef) }
    prLink = row?.prLink

    let watch = thread?.watch ?? detail?.watch
    waitLine = watch.flatMap { Self.waitLine($0, now: now) }

    let decision = thread?.decision ?? detail?.decision
    nextLine = decision.flatMap { Self.nextLine($0, now: now) }
    let preview = thread != nil ? thread?.pushPreview : detail?.pushPreview
    let message = preview?.action == "nudge" ? (preview?.message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "") : ""
    pushMessage = message.isEmpty ? nil : message

    let mutedAt = (thread?.muted ?? detail?.muted).flatMap(FleetWatching.parseDate)
    muted = mutedAt.map { $0 > now } ?? false
    mutedLine = muted ? mutedAt.map { "Muted until \(Self.clock($0, now: now))" } : nil

    let ownerAt = thread?.lastOwnerAt ?? detail?.lastOwnerAt
    ownerLine = ownerAt.flatMap(FleetWatching.parseDate).map { "You last wrote \(Self.ago($0, now: now))" }
  }

  static func prLine(_ pr: FleetPR, shortRef: String?) -> String? {
    var parts: [String] = []
    if let ref = shortRef ?? pr.ref, !ref.isEmpty { parts.append(ref) }
    if let state = pr.state?.lowercased(), !state.isEmpty { parts.append(state) }
    if let ci = pr.ci, let state = ci.state?.lowercased(), !state.isEmpty {
      switch state {
      case "failure", "failing", "error":
        parts.append(ci.failing.isEmpty ? "CI failing" : "CI failing: \(ci.failing.prefix(3).joined(separator: ", "))")
      case "pending":
        parts.append(ci.pending.isEmpty ? "CI running" : "CI running: \(ci.pending.prefix(3).joined(separator: ", "))")
      case "success": parts.append("CI green")
      default: parts.append("CI \(state)")
      }
    }
    if let open = pr.unresolvedThreads, open > 0 { parts.append("\(open) unresolved") }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  /// What the thread waits on and since when, in the owner's words.
  static func waitLine(_ watch: FleetWatch, now: Date) -> String? {
    let on = watch.waitingOn?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let since = (watch.group == "waiting" ? watch.waitSince ?? watch.since : watch.since).flatMap(FleetWatching.parseDate)
    let time = since.map { " for \(FleetWatching.duration(now.timeIntervalSince($0)))" } ?? ""
    switch watch.group {
    case "you": return "Waits on \(on.isEmpty ? "your answer" : on)\(time)"
    case "waiting": return "Waits on \(on.isEmpty ? "CI or BuildBot3" : on)\(time)"
    case "working": return "Agent working\(time)"
    case "push": return "Stopped\(time); the supervisor pushes it"
    case "blocked": return "Blocked by infra\(time)"
    default: return on.isEmpty ? (time.isEmpty ? nil : "Quiet\(time)") : "Waits on \(on)\(time)"
    }
  }

  /// "Next: nudge. <why>"; a wait names when it ends.
  static func nextLine(_ decision: FleetDecision, now: Date) -> String? {
    let action = decision.action?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !action.isEmpty else { return nil }
    let words: String
    switch action {
    case "nudge": words = "nudge the agent"
    case "ask-user": words = "ask you"
    case "wait": words = decision.notBefore.flatMap(FleetWatching.parseDate).map { "wait until \(clock($0, now: now))" } ?? "wait"
    case "none", "skip": words = "nothing"
    default: words = action.replacingOccurrences(of: "-", with: " ")
    }
    let reason = decision.reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return reason.isEmpty ? "Next: \(words)." : "Next: \(words). \(reason)"
  }

  static func ago(_ date: Date, now: Date) -> String {
    let s = now.timeIntervalSince(date)
    return s < 60 ? "just now" : "\(FleetWatching.duration(s)) ago"
  }

  /// "3:05 PM" today, "Oct 14, 3:05 PM" otherwise.
  static func clock(_ date: Date, now: Date) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = Calendar.current.isDate(date, inSameDayAs: now) ? "h:mm a" : "MMM d, h:mm a"
    return formatter.string(from: date)
  }

  /// The end of a long message, where the agent's latest words are.
  /// Snaps forward to a sentence or word boundary inside the leading window
  /// so excerpts never start mid-word or mid-clause.
  static func tail(_ text: String, _ max: Int) -> String {
    guard max > 1, text.count > max else {
      return text.count > max ? String(text.suffix(Swift.max(0, max))) : text
    }
    let sliceLen = max - 1
    let startIdx = text.index(text.endIndex, offsetBy: -sliceLen)
    let slice = String(text[startIdx...])
    let alreadyClean: Bool = {
      if startIdx > text.startIndex {
        let prev = text[text.index(before: startIdx)]
        if prev == "\n" { return true }
        if text.distance(from: text.startIndex, to: startIdx) >= 2 {
          let prevTwo = String(text[text.index(startIdx, offsetBy: -2)..<startIdx])
          if prevTwo.range(of: #"[.!?]\s"#, options: .regularExpression) != nil,
             let first = slice.first, first.isUppercase || first.isNumber {
            return true
          }
        }
      }
      return false
    }()
    var body = slice
    if !alreadyClean {
      let sentScan = Int(Double(slice.count) * 0.55)
      let wordScan = Int(Double(slice.count) * 0.35)
      if sentScan > 0 {
        let sentEnd = slice.index(slice.startIndex, offsetBy: sentScan)
        let sentHead = String(slice[..<sentEnd])
        if let sentRange = sentHead.range(of: #"[.!?]\s+(?=[A-Z0-9*"'`(])"#, options: .regularExpression) {
          let trimmed = String(slice[sentRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
          if !trimmed.isEmpty { body = trimmed }
        } else if wordScan > 0,
                  startIdx > text.startIndex,
                  let prev = text[text.index(before: startIdx)] as Character?,
                  let first = slice.first,
                  !prev.isWhitespace, !first.isWhitespace,
                  let wsRange = String(slice[..<slice.index(slice.startIndex, offsetBy: wordScan)]).range(of: #"\s+"#, options: .regularExpression) {
          let trimmed = String(slice[wsRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
          if !trimmed.isEmpty { body = trimmed }
        }
      }
    }
    return "\u{2026}" + body.trimmingCharacters(in: .whitespaces)
  }
}

/// What Push now, Mute or Unmute did, in the owner's words.
enum FleetThreadOutcome {
  static func push(_ delivery: FleetDelivery?) -> FleetNote {
    let detail = delivery?.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let shown = detail.isEmpty ? nil : String(detail.prefix(300))
    switch delivery?.status {
    case "sent": return FleetNote(text: "Pushed. Sent to the agent.", isError: false)
    case "queued": return FleetNote(text: shown ?? "Saved. It goes once the Mac can type.", isError: false)
    case "dry-run": return FleetNote(text: "Dry run, nothing sent.", isError: false)
    case "blocked": return FleetNote(text: "Not sent: \(shown ?? "blocked")", isError: true)
    default: return FleetNote(text: "Not sent: \(shown ?? "the send failed")", isError: true)
    }
  }

  /// A typed reply: POST /fleet/api/send, or a question's { reply }.
  static func reply(_ delivery: FleetDelivery?) -> FleetNote {
    if let note = delivery?.outcomeNote { return note }
    let detail = delivery?.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let shown = detail.isEmpty ? nil : String(detail.prefix(300))
    switch delivery?.status {
    case "sent": return FleetNote(text: "Sent to the agent.", isError: false)
    case "queued": return FleetNote(text: shown ?? "Saved. It goes once the Mac can type.", isError: false)
    case "dry-run": return FleetNote(text: "Dry run, nothing sent.", isError: false)
    case "blocked": return FleetNote(text: "Not sent: \(shown ?? "blocked")", isError: true)
    default: return FleetNote(text: "Not sent: \(shown ?? "the send failed")", isError: true)
    }
  }

  static func muted(_ until: String?, now: Date = Date()) -> FleetNote {
    guard let at = until.flatMap(FleetWatching.parseDate) else { return FleetNote(text: "Unmuted.", isError: false) }
    return FleetNote(text: "Muted until \(FleetThreadSummary.clock(at, now: now)).", isError: false)
  }
}

/// "Open chat": a link that lands in that exact chat, else the app that
/// shows its workspace, else nothing (a Claude Code terminal session), with
/// the label and note saying where it is.
enum FleetChatOpener {
  enum Target: Equatable {
    case link(URL)
    case app(bundleIdentifier: String, name: String)
    /// No link and no app to bring forward: the label says where it is.
    case nowhere
  }

  static func target(_ chat: FleetOpenChat) -> Target {
    if let link = chat.link { return .link(link) }
    if let bundle = chat.bundleIdentifier, let name = chat.appName { return .app(bundleIdentifier: bundle, name: name) }
    return .nowhere
  }

  /// The button's words: "Open chat" for a link, "Open Conductor" for the app.
  static func buttonTitle(_ chat: FleetOpenChat) -> String? {
    switch target(chat) {
    case .link: return "Open chat"
    case let .app(_, name): return "Open \(name)"
    case .nowhere: return nil
    }
  }
}
