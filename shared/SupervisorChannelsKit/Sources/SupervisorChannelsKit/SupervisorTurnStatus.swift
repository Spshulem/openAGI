import Foundation

/// One turn main is running or holding, as it reports it (the newest history
/// page's `inFlight`, or `active` from `/conversations/:thread/turns`).
public struct HubTurnProgress: Equatable, Sendable {
  public var requestId: String
  /// queued, routing, context, model, tool, saving, ...
  public var stage: String
  /// When main took the message (it may have waited in the queue first).
  public var queuedAt: Date?
  /// When it began running; nil while it waits.
  public var runningSince: Date?
  /// Its last progress (a stage or tool change).
  public var updatedAt: Date?
  /// The action it is running now.
  public var tool: String?

  public init(requestId: String, stage: String, queuedAt: Date? = nil, runningSince: Date? = nil, updatedAt: Date? = nil, tool: String? = nil) {
    self.requestId = requestId
    self.stage = stage
    self.queuedAt = queuedAt
    self.runningSince = runningSince
    self.updatedAt = updatedAt
    self.tool = tool
  }

  public var isRunning: Bool { stage != "queued" }

  /// Parses main's ISO-8601 times (with or without fractional seconds).
  public static func date(_ text: String?) -> Date? {
    guard let text, !text.isEmpty else { return nil }
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = fractional.date(from: text) { return date }
    return ISO8601DateFormatter().date(from: text)
  }
}

/// What this device itself is doing with its latest send.
public enum LocalTurnPhase: Equatable, Sendable {
  case idle
  /// Send tapped; main has not acknowledged it yet.
  case submitting
  /// This device's stream of the reply is open (stage from that stream).
  case streaming(requestId: String?, stage: String?)
  /// This device's stream ended before the reply (a timeout or a dropped
  /// connection); main keeps running the turn.
  case streamLost(requestId: String?, at: Date)
}

/// Whether this device can reach main right now.
public enum HubLink: Equatable, Sendable {
  case reachable(lastSync: Date?)
  case unreachable(since: Date, lastSync: Date?)
}

/// The one line under the conversation that says where the current turn
/// stands, the same on the Mac and the iPhone, built only from what main and
/// this device actually know.
public struct SupervisorTurnStatus: Equatable, Sendable {
  public enum Kind: Equatable, Sendable {
    case idle
    /// Sent; main has not confirmed it yet.
    case sending
    /// Main has it; it waits behind another turn.
    case waiting
    case working
    /// A tool has been running a long time; it may simply be slow.
    case slow
    /// No progress for a long time.
    case stalled
    /// This device lost the live reply, or main; main may still be working.
    case reconnecting
    case offline
  }

  public struct Thresholds: Equatable, Sendable {
    /// A tool quiet this long reads as slow.
    public var slowAfter: TimeInterval
    /// Any turn quiet this long reads as stalled.
    public var stalledAfter: TimeInterval
    /// Main unreachable this long reads as offline (before: reconnecting).
    public var offlineAfter: TimeInterval
    public init(slowAfter: TimeInterval = 60, stalledAfter: TimeInterval = 300, offlineAfter: TimeInterval = 30) {
      self.slowAfter = slowAfter
      self.stalledAfter = stalledAfter
      self.offlineAfter = offlineAfter
    }
  }

  public var kind: Kind
  public var headline: String
  public var detail: String?
  public var requestId: String?

  public var isActive: Bool { kind != .idle }
  public var showsSpinner: Bool { [.sending, .waiting, .working, .slow, .reconnecting].contains(kind) }

  public static let idle = SupervisorTurnStatus(kind: .idle, headline: "", detail: nil, requestId: nil)

  public static func make(local: LocalTurnPhase, hubTurns: [HubTurnProgress], link: HubLink, now: Date,
                          thresholds: Thresholds = Thresholds()) -> SupervisorTurnStatus {
    let localId: String? = {
      switch local {
      case let .streaming(id, _): return id
      case let .streamLost(id, _): return id
      default: return nil
      }
    }()
    let running = hubTurns.first { $0.isRunning && ($0.requestId == localId || localId == nil) } ?? hubTurns.first(where: \.isRunning)
    let mineWaiting = localId.flatMap { id in hubTurns.first { $0.requestId == id && !$0.isRunning } }

    // Main out of reach: say so, and what was last known.
    if case let .unreachable(since, lastSync) = link {
      let down = now.timeIntervalSince(since)
      let last = lastSync.map { " Last update \(Self.duration(now.timeIntervalSince($0))) ago." } ?? ""
      let wasWorking = running != nil || local != .idle
      if down >= thresholds.offlineAfter {
        return SupervisorTurnStatus(kind: .offline, headline: "Can't reach the Supervisor · retrying",
                                    detail: (wasWorking ? "A reply may still be running there." : "") + last,
                                    requestId: running?.requestId ?? localId)
      }
      return SupervisorTurnStatus(kind: .reconnecting, headline: "Reconnecting…",
                                  detail: wasWorking ? "A reply may still be running there.\(last)" : nil,
                                  requestId: running?.requestId ?? localId)
    }

    if let running {
      let started = running.runningSince ?? running.queuedAt
      let elapsed = started.map { now.timeIntervalSince($0) } ?? 0
      // Slow and stalled need a real progress time. An older Supervisor
      // reports only when the turn entered its queue, which says nothing
      // about progress: such a turn reads as working, never as stuck.
      let quiet = running.updatedAt.map { now.timeIntervalSince($0) }
      let doing = Self.stageLabel(running.stage, tool: running.tool)
      let lost: String? = {
        if case .streamLost = local { return "Live updates dropped; following it on the Supervisor." }
        return nil
      }()
      if let quiet, quiet >= thresholds.stalledAfter {
        return SupervisorTurnStatus(kind: .stalled, headline: "No progress for \(Self.duration(quiet)) · \(doing)",
                                    detail: "It may be stuck. Send now stops it and sends your next message.",
                                    requestId: running.requestId)
      }
      if running.stage == "tool", let quiet, quiet >= thresholds.slowAfter {
        return SupervisorTurnStatus(kind: .slow, headline: "\(doing) · \(Self.duration(quiet)) so far",
                                    detail: lost ?? "Still running; some tools take a while.",
                                    requestId: running.requestId)
      }
      return SupervisorTurnStatus(kind: .working, headline: "\(doing) · \(Self.duration(elapsed))",
                                  detail: lost, requestId: running.requestId)
    }

    if let mineWaiting {
      return SupervisorTurnStatus(kind: .waiting, headline: "Received · waiting to start",
                                  detail: nil, requestId: mineWaiting.requestId)
    }

    switch local {
    case .idle:
      return .idle
    case .submitting:
      return SupervisorTurnStatus(kind: .sending, headline: "Sending…", detail: nil, requestId: nil)
    case let .streaming(id, stage):
      // A main too old to list its turns: the stream is all there is.
      return SupervisorTurnStatus(kind: .working, headline: Self.stageLabel(stage ?? "model", tool: nil), detail: nil, requestId: id)
    case let .streamLost(id, at):
      return SupervisorTurnStatus(kind: .reconnecting, headline: "Checking on the reply…",
                                  detail: "Live updates dropped \(Self.duration(now.timeIntervalSince(at))) ago; the reply will appear when it is stored.",
                                  requestId: id)
    }
  }

  /// What the queued messages wait behind, for the queue's header.
  public static func waitingBehind(_ running: HubTurnProgress?, runningText: String?, now: Date) -> String? {
    guard let running, running.isRunning else { return nil }
    let started = running.runningSince ?? running.queuedAt
    let what = runningText.map { text -> String in
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      return trimmed.count > 48 ? "“\(trimmed.prefix(47))…”" : "“\(trimmed)”"
    } ?? "the current reply"
    let since = started.map { " · \(duration(now.timeIntervalSince($0)))" } ?? ""
    return "Waits for \(what) (\(stageLabel(running.stage, tool: running.tool).lowercased())\(since))"
  }

  public static func stageLabel(_ stage: String, tool: String?) -> String {
    switch stage {
    case "queued": return "Waiting to start"
    case "routing": return "Choosing the right agent"
    case "accepted": return "Request saved"
    case "context": return "Gathering context"
    case "tool": return tool.map { "Using \(Self.toolName($0))" } ?? "Using tools"
    case "saving": return "Saving the answer"
    default: return "Thinking"
    }
  }

  /// fleet_send_message -> "fleet send message"; mcp__paseo__list_agents -> "paseo list agents".
  static func toolName(_ raw: String) -> String {
    let parts = raw.split(separator: "__").map(String.init)
    let core = parts.count >= 3 && parts[0] == "mcp" ? parts.dropFirst().joined(separator: " ") : raw
    return core.replacingOccurrences(of: "_", with: " ")
  }

  /// 45s, 2m 05s, 1h 03m.
  public static func duration(_ seconds: TimeInterval) -> String {
    let total = max(0, Int(seconds.rounded(.down)))
    if total < 60 { return "\(total)s" }
    if total < 3600 { return String(format: "%dm %02ds", total / 60, total % 60) }
    return String(format: "%dh %02dm", total / 3600, (total % 3600) / 60)
  }
}
