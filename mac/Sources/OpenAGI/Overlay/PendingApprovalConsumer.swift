import Foundation
import SupervisorChannelsKit

/// The local daemon's durable human-approval queue.
///
/// Approvals used to reach the Mac only as a notification/outreach event. That
/// made the notification the sole reliable button: a newer suggestion could
/// push the approval below Quick Ask's six-row limit, and restarting the app
/// advanced the outreach cursor without rebuilding unresolved items. This
/// consumer always reconciles against `/pending-actions`, so the floating UI is
/// an authoritative approval surface rather than a transient event viewer.
struct PendingApproval: Identifiable, Decodable, Equatable, Sendable {
  let id: String
  let toolName: String
  let summary: String
  let status: String
  let mode: String?
  let createdAt: String?
  let raisedAt: String?
  let sourceSessionId: String?
  let codingReply: CodingReplyReview?
  let fleetMessage: FleetMessageReview?

  /// fleet_send_message: the owner's own words, typed into a coding thread.
  /// The generic summary is cut at 240 characters; this is the whole text.
  struct FleetMessageReview: Decodable, Equatable, Sendable {
    let key: String
    let message: String
    let name: String?

    var text: String { "To \(name ?? key) (\(key))\n\n\(message)" }
  }

  /// The complete text to read before approving, for tools that send words
  /// to an agent. Nil for every other tool.
  var reviewText: String? { codingReply?.text ?? fleetMessage?.text }

  /// A tool that sends words to an agent, whose full text this build could
  /// not decode: approve it where the full text is shown instead.
  var needsDashboardReview: Bool {
    ["reply_to_coding_agent", "start_coding_agent", "fleet_send_message"].contains(toolName) && reviewText == nil
  }

  struct CodingReplyReview: Decodable, Equatable, Sendable {
    let provider: String
    let sessionId: String
    let project: String?
    let message: String
    let workspaceId: String?
    let model: String?
    let effort: String?

    var text: String {
      "\(provider) · \(project ?? "Coding session")\nSession: \(sessionId)\n"
        + (workspaceId == nil ? "" : "Model: \(model ?? "Provider default") · Effort: \(effort ?? "Provider default")\nCodex: read-only. Claude: manual permissions. No automatic permission approvals.\n")
        + "\n\(message)\n\nProvider usage may be charged. CLI usage is not capped by the OpenAGI chat budget. Later provider permission requests need a separate decision."
    }
  }

  private struct Context: Decodable {
    let sessionId: String?
  }

  enum CodingKeys: String, CodingKey {
    case id, toolName, summary, status, mode, createdAt, raisedAt, context, args
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    toolName = try c.decodeIfPresent(String.self, forKey: .toolName) ?? "agent_action"
    summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? "Agent action needs approval"
    status = try c.decodeIfPresent(String.self, forKey: .status) ?? "pending"
    mode = try? c.decodeIfPresent(String.self, forKey: .mode)
    createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
    raisedAt = try? c.decodeIfPresent(String.self, forKey: .raisedAt)
    sourceSessionId = try c.decodeIfPresent(Context.self, forKey: .context)?.sessionId
    codingReply = ["reply_to_coding_agent", "start_coding_agent"].contains(toolName)
      ? try? c.decode(CodingReplyReview.self, forKey: .args) : nil
    fleetMessage = toolName == "fleet_send_message"
      ? try? c.decode(FleetMessageReview.self, forKey: .args) : nil
  }
}

private struct PendingApprovalsResponse: Decodable {
  let actions: [PendingApproval]
}

private struct PendingApprovalDecisionResponse: Decodable {
  let error: String?
  let result: PendingApprovalExecutionResult?
}

private struct PendingApprovalExecutionResult: Decodable {
  let sessionId: String?
  let note: String?
}

@MainActor
final class PendingApprovalConsumer: ObservableObject {
  static let shared = PendingApprovalConsumer()

  @Published private(set) var items: [PendingApproval] = []
  @Published private(set) var inFlight: Set<String> = []
  @Published private(set) var isDismissingAll: Bool = false
  @Published private(set) var lastOutcome: String? = nil
  @Published private(set) var lastError: String? = nil
  @Published private(set) var lastChatSessionId: String? = nil
  @Published var overlayExpanded: Bool = false

  nonisolated static let actedTombstoneTTL: TimeInterval = 90
  private var recentlyActedIds: [String: Date] = [:]

  func toggleOverlayExpanded() {
    overlayExpanded.toggle()
  }

  /// Pure helper for pruning expired tombstones and filtering incoming pending approvals.
  nonisolated static func activeTombstoneIDs(
    from tombstones: [String: Date],
    now: Date = Date(),
    ttl: TimeInterval = actedTombstoneTTL
  ) -> Set<String> {
    Set(tombstones.compactMap { id, actedAt in
      now.timeIntervalSince(actedAt) <= ttl ? id : nil
    })
  }

  nonisolated static func filterUnacted(
    _ incoming: [PendingApproval],
    tombstones: [String: Date],
    now: Date = Date(),
    ttl: TimeInterval = actedTombstoneTTL
  ) -> [PendingApproval] {
    let active = activeTombstoneIDs(from: tombstones, now: now, ttl: ttl)
    guard !active.isEmpty else { return incoming }
    return incoming.filter { !active.contains($0.id) }
  }

  private func pruneExpiredTombstones(now: Date = Date()) {
    recentlyActedIds = recentlyActedIds.filter { now.timeIntervalSince($0.value) <= Self.actedTombstoneTTL }
  }

  /// Only the newest reconciliation may publish. Refreshes arrive from panel
  /// appearance, SSE, and decisions, so response order is not request order.
  private var refreshGeneration: UInt64 = 0
  private var activeComputerSessionId: String? = nil

  func refresh() async {
    refreshGeneration &+= 1
    let generation = refreshGeneration
    var req = URLRequest(url: AppState.buildURL(
      base: AppState.shared.baseURL,
      path: "/pending-actions?status=pending"))
    authed(&req)
    req.setValue("overlay", forHTTPHeaderField: "X-OpenAGI-Surface")
    req.timeoutInterval = 4
    do {
      let (data, response) = try await URLSession.shared.data(for: req)
      try AppState.ensureOK(response, data)
      let decoded = try JSONDecoder().decode(PendingApprovalsResponse.self, from: data)
      guard generation == refreshGeneration else { return }
      let now = Date()
      pruneExpiredTombstones(now: now)
      let overlayItems = decoded.actions.filter {
        $0.status == "pending" &&
          SupervisorChannelGrouping.shouldShowInOverlay(
            mode: $0.mode,
            raisedAtISO: $0.raisedAt,
            createdAtISO: $0.createdAt
          )
      }
      items = Self.filterUnacted(overlayItems, tombstones: recentlyActedIds, now: now)
      if items.isEmpty { overlayExpanded = false }
      lastError = nil
    } catch let error as MainConnectionError {
      guard generation == refreshGeneration else { return }
      lastError = error.localizedDescription
    } catch {
      guard generation == refreshGeneration else { return }
      lastError = "Couldn't refresh approvals."
    }
  }

  func approve(_ id: String) async { await decide(id, decision: "approve") }
  func deny(_ id: String) async { await decide(id, decision: "deny") }

  func dismissAll(mode: String? = nil, olderThanMs: Int? = nil) async {
    guard !isDismissingAll else { return }
    isDismissingAll = true
    defer { isDismissingAll = false }

    let targets = items.filter { mode == nil || $0.mode == mode }
    let now = Date()
    for target in targets {
      recentlyActedIds[target.id] = now
    }
    if let mode {
      items.removeAll { $0.mode == mode }
    } else {
      items.removeAll()
    }
    if items.isEmpty { overlayExpanded = false }

    var req = URLRequest(url: AppState.buildURL(
      base: AppState.shared.baseURL,
      path: "/pending-actions/dismiss-all"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    var payload: [String: Any] = ["reason": "dismissed all from overlay"]
    if let mode { payload["mode"] = mode }
    if let olderThanMs { payload["olderThanMs"] = olderThanMs }
    req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
    req.timeoutInterval = 30
    authed(&req)
    do {
      let (data, response) = try await URLSession.shared.data(for: req)
      try AppState.ensureOK(response, data)
      lastOutcome = "Cleared stale requests."
      lastError = nil
      await refresh()
    } catch {
      if !targets.isEmpty {
        await withTaskGroup(of: Void.self) { group in
          for item in targets {
            group.addTask {
              await self.decide(item.id, decision: "deny", rollbackSnapshot: item, skipPostRefresh: true)
            }
          }
        }
        await refresh()
        if items.allSatisfy({ mode != nil && $0.mode != mode }) {
          lastOutcome = "Cleared stale requests."
          lastError = nil
          return
        }
      }
      if let mainErr = error as? MainConnectionError {
        lastError = mainErr.localizedDescription
      } else {
        lastError = "Couldn't dismiss approvals."
      }
    }
  }

  private func decide(
    _ id: String,
    decision: String,
    rollbackSnapshot: PendingApproval? = nil,
    skipPostRefresh: Bool = false
  ) async {
    guard !inFlight.contains(id) else { return }
    inFlight.insert(id)
    defer { inFlight.remove(id) }

    let existingIndex = items.firstIndex(where: { $0.id == id })
    let approval = existingIndex.map { items[$0] } ?? rollbackSnapshot
    let sourceSessionId = approval?.sourceSessionId
    let isComputerUseApproval = Self.isComputerUseApproval(approval?.toolName)

    // Optimistically tombstone and hide BEFORE awaiting the network.
    recentlyActedIds[id] = Date()
    items.removeAll { $0.id == id }
    if items.isEmpty { overlayExpanded = false }

    func rollbackOptimisticRemoval() {
      recentlyActedIds.removeValue(forKey: id)
      guard let approval, !items.contains(where: { $0.id == id }) else { return }
      if let existingIndex, existingIndex <= items.count {
        items.insert(approval, at: existingIndex)
      } else {
        items.append(approval)
      }
    }

    var req = URLRequest(url: AppState.buildURL(
      base: AppState.shared.baseURL,
      path: "/pending-actions/\(id)/\(decision)"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = Data("{}".utf8)
    req.timeoutInterval = 30
    authed(&req)
    do {
      let (data, response) = try await URLSession.shared.data(for: req)
      guard let http = response as? HTTPURLResponse else {
        throw URLError(.badServerResponse)
      }
      if !(200..<300).contains(http.statusCode) {
        if let terminalError = Self.terminalDecisionError(statusCode: http.statusCode, data: data) {
          // 400 means the approved handler ran and failed; 404/409 means another
          // surface already claimed/decided it. Keep tombstoned — never rollback.
          if isComputerUseApproval {
            activeComputerSessionId = nil
            lastChatSessionId = sourceSessionId ?? lastChatSessionId
          }
          if !skipPostRefresh { await refresh() }
          lastOutcome = decision == "approve"
            ? "Approval recorded, but the action did not complete."
            : "The request was already being handled."
          lastError = terminalError
          return
        }
        try AppState.ensureOK(response, data)
      }
      let decoded = try? JSONDecoder().decode(PendingApprovalDecisionResponse.self, from: data)
      if decision == "approve" {
        if isComputerUseApproval {
          trackComputerSession(decoded?.result?.sessionId, chatSessionId: sourceSessionId)
          lastOutcome = activeComputerSessionId == nil
            ? "Approved — the agent is continuing in Chat."
            : "Approved — the computer task is running in Chat."
        } else {
          lastOutcome = decoded?.result?.note ?? "Approved."
        }
      } else {
        if isComputerUseApproval {
          activeComputerSessionId = nil
          lastChatSessionId = nil
        }
        lastOutcome = "Request denied."
      }
      lastError = nil
      if !skipPostRefresh { await refresh() }
    } catch let error as MainConnectionError {
      rollbackOptimisticRemoval()
      lastError = error.localizedDescription
    } catch {
      rollbackOptimisticRemoval()
      lastError = decision == "approve" ? "Approval failed. Try again." : "Couldn't deny the request."
    }
  }

  func clearOutcome() {
    lastOutcome = nil
    lastError = nil
    lastChatSessionId = nil
  }

  /// Hide the current banner without abandoning the authoritative session-end
  /// reconciliation. Internal visibility keeps this transition testable
  /// without driving the localhost approval route.
  func trackComputerSession(_ sessionId: String?, chatSessionId: String?) {
    activeComputerSessionId = sessionId
    lastChatSessionId = chatSessionId
  }

  /// Reconcile the transient approval banner with the durable computer-use
  /// session. Approval returns before the resumed agent finishes; a later SSE
  /// session-end event is the authoritative terminal state.
  func handleComputerUseEvent(_ data: String) {
    guard let sessionId = activeComputerSessionId,
          let terminal = Self.terminalComputerUseOutcome(sessionId: sessionId, data: data) else { return }
    activeComputerSessionId = nil
    lastChatSessionId = terminal.chatSessionId ?? lastChatSessionId
    lastOutcome = terminal.outcome
    lastError = terminal.error
  }

  static func terminalComputerUseOutcome(
    sessionId: String,
    data: String
  ) -> (outcome: String?, error: String?, chatSessionId: String?)? {
    guard let json = try? JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any],
          json["kind"] as? String == "session-end",
          let session = json["session"] as? [String: Any],
          session["id"] as? String == sessionId else { return nil }
    let chatSessionId = session["sourceSessionId"] as? String
    if session["status"] as? String == "ended" {
      return ("Computer task finished.", nil, chatSessionId)
    }
    return (nil, "Computer task stopped.", chatSessionId)
  }

  static func terminalDecisionError(statusCode: Int, data: Data) -> String? {
    guard statusCode == 400 || statusCode == 404 || statusCode == 409 else { return nil }
    let decoded = try? JSONDecoder().decode(PendingApprovalDecisionResponse.self, from: data)
    let message = decoded?.error?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let message, !message.isEmpty { return String(message.prefix(300)) }
    return statusCode == 400
      ? "The approved action failed during execution."
      : "This approval is no longer pending."
  }

  static func isComputerUseApproval(_ toolName: String?) -> Bool {
    toolName == "start_computer_use_session"
  }

  private func authed(_ req: inout URLRequest) {
    if let token = AppState.shared.authToken(), !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
  }
}
