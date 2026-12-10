import Foundation

/// Compact record of a coding agent session dispatched during a Supervisor turn,
/// matching the hub's `dispatchedAgents` array on Supervisor assistant messages.
public struct DispatchedAgentBrief: Identifiable, Equatable, Hashable, Codable, Sendable {
    public let threadKey: String
    public let title: String
    public let project: String?
    public let host: String?
    public let action: String
    public let state: String
    public let at: String?

    public var id: String { threadKey }

    public init(
        threadKey: String,
        title: String,
        project: String? = nil,
        host: String? = nil,
        action: String = "dispatched",
        state: String = "sent",
        at: String? = nil
    ) {
        self.threadKey = threadKey
        self.title = title
        self.project = project
        self.host = host
        self.action = action
        self.state = state
        self.at = at
    }

    private enum CodingKeys: String, CodingKey {
        case threadKey
        case title
        case project
        case host
        case action
        case state
        case at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let key = try c.decode(String.self, forKey: .threadKey)
        self.threadKey = key
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? key
        self.project = try? c.decodeIfPresent(String.self, forKey: .project)
        self.host = try? c.decodeIfPresent(String.self, forKey: .host)
        self.action = (try? c.decodeIfPresent(String.self, forKey: .action)) ?? "dispatched"
        self.state = (try? c.decodeIfPresent(String.self, forKey: .state)) ?? "sent"
        self.at = try? c.decodeIfPresent(String.self, forKey: .at)
    }
}

/// Lightweight message input accepted by `SupervisorChatPulse` so both macOS and
/// iOS chat view models can compute identical pulse state without coupling to
/// platform-specific message structs.
public struct ChatPulseMessageInput: Equatable, Sendable {
    public let id: String?
    public let role: String
    public let text: String
    public let dispatchedAgents: [DispatchedAgentBrief]

    public init(
        id: String? = nil,
        role: String,
        text: String,
        dispatchedAgents: [DispatchedAgentBrief] = []
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.dispatchedAgents = dispatchedAgents
    }
}

/// Aggregated Chat Pulse summary computed across recent Supervisor turns.
public struct ChatPulseSummary: Equatable, Sendable {
    public let pendingApprovals: [ApprovalCodePromptItem]
    public let recentDispatchedAgents: [DispatchedAgentBrief]

    public init(
        pendingApprovals: [ApprovalCodePromptItem] = [],
        recentDispatchedAgents: [DispatchedAgentBrief] = []
    ) {
        self.pendingApprovals = pendingApprovals
        self.recentDispatchedAgents = recentDispatchedAgents
    }

    public var waitingCount: Int { pendingApprovals.count }
    public var hasWaiting: Bool { !pendingApprovals.isEmpty }

    /// Concise Chat Pulse badge copy such as `"2 waiting for you"`, or `nil` when clear.
    public var waitingBannerText: String? {
        guard waitingCount > 0 else { return nil }
        return "\(waitingCount) waiting for you"
    }

    public var approveAllCommand: String? {
        guard !pendingApprovals.isEmpty else { return nil }
        return ApprovalCodeParser.approveAllCommand(for: pendingApprovals)
    }

    public var cancelAllCommand: String? {
        guard !pendingApprovals.isEmpty else { return nil }
        return ApprovalCodeParser.cancelAllCommand(for: pendingApprovals)
    }
}

/// Shared macOS + iOS logic for the Supervisor Chat Pulse bar:
/// - Tracks all **still-unresponded** `"yes NN"` approval prompts across recent
///   Supervisor turns, automatically clearing any code answered by a subsequent
///   owner reply (`"yes 12"`, `"no 12"`, `"cancel 12"`, `"approve all"`, `"cancel all"`, etc.).
/// - Aggregates recently dispatched coding agents (newest state per `threadKey`, max 12).
public enum SupervisorChatPulse {
    public static let defaultRecentWindow = 24
    public static let maxDispatchedAgents = 12

    private static let allCommandPattern = #"(?i)\b(?:approve|confirm|yes(?:\s+to)?|cancel|deny|reject|dismiss|skip|no(?:\s+to)?)\s+all\b"#
    private static let singleCodePattern = #"(?i)\b(?:yes|no|approve|approved|confirm|confirmed|cancel|cancelled|canceled|deny|denied|reject|rejected|skip|ok)\s+['"\u2018\u2019\u201C\u201D`]*(\d{2,3})['"\u2018\u2019\u201C\u201D`]*(?:\b|$)"#
    private static let codeListSegmentPattern = #"(?i)\b(?:yes|no|approve|confirm|cancel|deny|reject|skip)\s+((?:\d{2,3})(?:\s*(?:,|&|\band\b)\s*\d{2,3})+)\b"#

    private static let allCommandRegex: NSRegularExpression? = try? NSRegularExpression(pattern: allCommandPattern)
    private static let singleCodeRegex: NSRegularExpression? = try? NSRegularExpression(pattern: singleCodePattern)
    private static let codeListSegmentRegex: NSRegularExpression? = try? NSRegularExpression(pattern: codeListSegmentPattern)
    private static let digitsRegex: NSRegularExpression? = try? NSRegularExpression(pattern: #"\b(\d{2,3})\b"#)

    /// Parses an owner reply to determine whether it resolves all prior pending
    /// codes or a specific set of numeric confirmation codes.
    public static func resolvedApprovalOutcome(in ownerText: String) -> (resolvesAll: Bool, resolvedCodes: Set<String>) {
        let trimmed = ownerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return (false, []) }

        let fullRange = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        if let allRx = allCommandRegex,
           allRx.firstMatch(in: trimmed, range: fullRange) != nil {
            return (true, [])
        }

        var codes = Set<String>()

        if let singleRx = singleCodeRegex {
            for match in singleRx.matches(in: trimmed, range: fullRange) {
                if match.numberOfRanges > 1,
                   let r = Range(match.range(at: 1), in: trimmed) {
                    codes.insert(String(trimmed[r]))
                }
            }
        }

        // Also support shorthand lists like "yes 12, 22" or "cancel 12 and 22".
        if let listRx = codeListSegmentRegex,
           let numRx = digitsRegex {
            for match in listRx.matches(in: trimmed, range: fullRange) {
                guard match.numberOfRanges > 1,
                      let segRange = Range(match.range(at: 1), in: trimmed) else { continue }
                let segment = String(trimmed[segRange])
                let segNSRange = NSRange(segment.startIndex..<segment.endIndex, in: segment)
                for numMatch in numRx.matches(in: segment, range: segNSRange) {
                    if numMatch.numberOfRanges > 1,
                       let nr = Range(numMatch.range(at: 1), in: segment) {
                        codes.insert(String(segment[nr]))
                    }
                }
            }
        }

        return (false, codes)
    }

    /// Returns all still-unresponded `"yes NN"` approval items across the recent
    /// message window, preserving appearance order and deduplicating by code.
    public static func unrespondedApprovals(
        in messages: [ChatPulseMessageInput],
        recentWindow: Int = defaultRecentWindow
    ) -> [ApprovalCodePromptItem] {
        summarize(messages: messages, recentWindow: recentWindow).pendingApprovals
    }

    /// Computes both still-unresponded approval prompts and recently dispatched
    /// coding agents across the recent Supervisor conversation window.
    public static func summarize(
        messages: [ChatPulseMessageInput],
        recentWindow: Int = defaultRecentWindow
    ) -> ChatPulseSummary {
        let windowSize = max(1, recentWindow)
        let slice = messages.count > windowSize ? Array(messages.suffix(windowSize)) : messages

        var pendingOrder: [String] = []
        var pendingByCode: [String: ApprovalCodePromptItem] = [:]

        for msg in slice {
            let role = msg.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if role == "assistant" {
                let prompts = ApprovalCodeParser.extractAll(from: msg.text)
                for item in prompts {
                    if pendingByCode[item.code] == nil {
                        pendingOrder.append(item.code)
                    }
                    pendingByCode[item.code] = item
                }
            } else if role == "user" || role == "owner" {
                let outcome = resolvedApprovalOutcome(in: msg.text)
                if outcome.resolvesAll {
                    pendingOrder.removeAll()
                    pendingByCode.removeAll()
                } else if !outcome.resolvedCodes.isEmpty {
                    for code in outcome.resolvedCodes {
                        pendingByCode.removeValue(forKey: code)
                    }
                    pendingOrder.removeAll { pendingByCode[$0] == nil }
                }
            }
        }

        let pendingApprovals = pendingOrder.compactMap { pendingByCode[$0] }

        // Collect unique dispatched agents newest-first (most recent turn wins).
        var seenAgentKeys = Set<String>()
        var recentAgents: [DispatchedAgentBrief] = []
        for msg in slice.reversed() {
            let role = msg.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard role == "assistant" else { continue }
            for agent in msg.dispatchedAgents {
                let key = agent.threadKey.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !key.isEmpty, seenAgentKeys.insert(key).inserted else { continue }
                recentAgents.append(agent)
                if recentAgents.count >= maxDispatchedAgents { break }
            }
            if recentAgents.count >= maxDispatchedAgents { break }
        }

        return ChatPulseSummary(
            pendingApprovals: pendingApprovals,
            recentDispatchedAgents: recentAgents
        )
    }
}
