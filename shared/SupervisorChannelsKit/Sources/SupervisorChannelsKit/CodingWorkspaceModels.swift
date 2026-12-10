import Foundation

/// Canonical execution state of an OpenAGI coding chat, independent of which
/// runner executed prior turns (Slice 1/2 contract: `/coding/api/*`).
public enum CodingExecutionState: String, Codable, Hashable, CaseIterable, Sendable {
    case historyOnly = "history_only"
    case linkedLive = "linked_live"
    case verifiedResumable = "verified_resumable"
    case directOwned = "direct_owned"

    public var badgeLabel: String {
        switch self {
        case .historyOnly: return "History only"
        case .linkedLive: return "Live linked"
        case .verifiedResumable: return "Resumable"
        case .directOwned: return "Direct"
        }
    }

    public var symbolName: String {
        switch self {
        case .historyOnly: return "clock.arrow.circlepath"
        case .linkedLive: return "bolt.fill"
        case .verifiedResumable: return "arrow.clockwise.circle"
        case .directOwned: return "cpu"
        }
    }

    public var canAcceptDirectReply: Bool {
        self != .historyOnly
    }
}

public struct CodingProjectStats: Codable, Hashable, Sendable {
    public let total: Int
    public let active: Int
    public let archived: Int
    public let waiting: Int
    public let lastActivityAt: String?

    public init(total: Int = 0, active: Int = 0, archived: Int = 0, waiting: Int = 0, lastActivityAt: String? = nil) {
        self.total = total
        self.active = active
        self.archived = archived
        self.waiting = waiting
        self.lastActivityAt = lastActivityAt
    }
}

public struct CodingProject: Codable, Hashable, Identifiable, Sendable {
    public let projectId: String
    public let slug: String
    public let name: String
    public let repoSlug: String?
    public let roots: [String]
    public let aliases: [String]
    public let createdAt: String?
    public let updatedAt: String?
    public let stats: CodingProjectStats

    public var id: String { projectId }

    public init(
        projectId: String,
        slug: String,
        name: String,
        repoSlug: String? = nil,
        roots: [String] = [],
        aliases: [String] = [],
        createdAt: String? = nil,
        updatedAt: String? = nil,
        stats: CodingProjectStats = CodingProjectStats()
    ) {
        self.projectId = projectId
        self.slug = slug
        self.name = name
        self.repoSlug = repoSlug
        self.roots = roots
        self.aliases = aliases
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.stats = stats
    }

    private enum CodingKeys: String, CodingKey {
        case projectId, slug, name, repoSlug, roots, aliases, createdAt, updatedAt, stats
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        projectId = try c.decode(String.self, forKey: .projectId)
        slug = (try? c.decodeIfPresent(String.self, forKey: .slug)) ?? projectId
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? slug
        repoSlug = try? c.decodeIfPresent(String.self, forKey: .repoSlug)
        roots = (try? c.decodeIfPresent([String].self, forKey: .roots)) ?? []
        aliases = (try? c.decodeIfPresent([String].self, forKey: .aliases)) ?? []
        createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
        stats = (try? c.decodeIfPresent(CodingProjectStats.self, forKey: .stats)) ?? CodingProjectStats()
    }
}

public struct CodingProvenanceLink: Codable, Hashable, Identifiable, Sendable {
    public let sourceKind: String
    public let hostNodeId: String?
    public let externalId: String
    public let role: String?
    public let importedAt: String?

    public var id: String { "\(sourceKind):\(hostNodeId ?? "local"):\(externalId)" }

    public init(
        sourceKind: String,
        hostNodeId: String? = nil,
        externalId: String,
        role: String? = nil,
        importedAt: String? = nil
    ) {
        self.sourceKind = sourceKind
        self.hostNodeId = hostNodeId
        self.externalId = externalId
        self.role = role
        self.importedAt = importedAt
    }
}

public struct CodingExecutionBinding: Codable, Hashable, Sendable {
    public let mode: String
    public let runner: String
    public let hostNodeId: String
    public let externalRef: String?

    public init(mode: String, runner: String, hostNodeId: String, externalRef: String? = nil) {
        self.mode = mode
        self.runner = runner
        self.hostNodeId = hostNodeId
        self.externalRef = externalRef
    }
}

public struct CodingChat: Codable, Hashable, Identifiable, Sendable {
    public let chatId: String
    public let projectId: String
    public let workspaceId: String?
    public let hostNodeId: String
    public let title: String
    public let executionState: CodingExecutionState
    public let historyOnlyReason: String?
    public let executionBinding: CodingExecutionBinding?
    public let provenance: [CodingProvenanceLink]
    public let prRefs: [String]
    public let branch: String?
    public let provider: String?
    public let model: String?
    public let status: String
    public let archivedAt: String?
    public let eventCount: Int
    public let lastSeq: Int
    public let lastMessagePreview: String
    public let createdAt: String?
    public let updatedAt: String?

    public var id: String { chatId }
    public var isArchived: Bool { archivedAt != nil }

    public var runnerDisplayLabel: String {
        let raw = (executionBinding?.runner ?? provider ?? "unknown").lowercased()
        switch raw {
        case "paseo": return "Paseo"
        case "codex": return "Codex"
        case "claude": return "Claude"
        case "antigravity": return "Antigravity"
        case "direct": return "OpenAGI Direct"
        default: return raw.capitalized
        }
    }

    public var historyOnlyBannerMessage: String? {
        guard executionState == .historyOnly else { return nil }
        switch historyOnlyReason {
        case "paseo_archived":
            return "Imported from an archived Paseo session (read-only). Verify resume or start a follow-up chat."
        case "cwd_missing_on_host":
            return "Workspace folder is no longer on this host (read-only archive). Start a follow-up chat to continue."
        case "codex_app_owned", "codex_cli_ownership_unverified":
            return "Owned by the Codex app or unverified CLI session (read-only here to prevent duplicate writers)."
        case "conductor_hosted", "conductor_owned":
            return "Hosted by Conductor (read-only here to prevent forking behind Conductor)."
        case "writer_locked":
            return "An external writer currently holds a lock on this session (read-only until closed)."
        default:
            return "Imported read-only history. Verify resume or start a new follow-up chat."
        }
    }

    public init(
        chatId: String,
        projectId: String,
        workspaceId: String? = nil,
        hostNodeId: String = "local",
        title: String,
        executionState: CodingExecutionState = .historyOnly,
        historyOnlyReason: String? = nil,
        executionBinding: CodingExecutionBinding? = nil,
        provenance: [CodingProvenanceLink] = [],
        prRefs: [String] = [],
        branch: String? = nil,
        provider: String? = nil,
        model: String? = nil,
        status: String = "idle",
        archivedAt: String? = nil,
        eventCount: Int = 0,
        lastSeq: Int = 0,
        lastMessagePreview: String = "",
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.chatId = chatId
        self.projectId = projectId
        self.workspaceId = workspaceId
        self.hostNodeId = hostNodeId
        self.title = title
        self.executionState = executionState
        self.historyOnlyReason = historyOnlyReason
        self.executionBinding = executionBinding
        self.provenance = provenance
        self.prRefs = prRefs
        self.branch = branch
        self.provider = provider
        self.model = model
        self.status = status
        self.archivedAt = archivedAt
        self.eventCount = eventCount
        self.lastSeq = lastSeq
        self.lastMessagePreview = lastMessagePreview
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case chatId, projectId, workspaceId, hostNodeId, title, executionState, historyOnlyReason
        case executionBinding, provenance, prRefs, branch, provider, model, status, archivedAt
        case eventCount, lastSeq, lastMessagePreview, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        chatId = try c.decode(String.self, forKey: .chatId)
        projectId = (try? c.decodeIfPresent(String.self, forKey: .projectId)) ?? "general"
        workspaceId = try? c.decodeIfPresent(String.self, forKey: .workspaceId)
        hostNodeId = (try? c.decodeIfPresent(String.self, forKey: .hostNodeId)) ?? "local"
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? chatId
        let rawState = (try? c.decodeIfPresent(String.self, forKey: .executionState)) ?? "history_only"
        executionState = CodingExecutionState(rawValue: rawState) ?? .historyOnly
        historyOnlyReason = try? c.decodeIfPresent(String.self, forKey: .historyOnlyReason)
        executionBinding = try? c.decodeIfPresent(CodingExecutionBinding.self, forKey: .executionBinding)
        provenance = (try? c.decodeIfPresent([CodingProvenanceLink].self, forKey: .provenance)) ?? []
        prRefs = (try? c.decodeIfPresent([String].self, forKey: .prRefs)) ?? []
        branch = try? c.decodeIfPresent(String.self, forKey: .branch)
        provider = try? c.decodeIfPresent(String.self, forKey: .provider)
        model = try? c.decodeIfPresent(String.self, forKey: .model)
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "idle"
        archivedAt = try? c.decodeIfPresent(String.self, forKey: .archivedAt)
        eventCount = (try? c.decodeIfPresent(Int.self, forKey: .eventCount)) ?? 0
        lastSeq = (try? c.decodeIfPresent(Int.self, forKey: .lastSeq)) ?? 0
        lastMessagePreview = (try? c.decodeIfPresent(String.self, forKey: .lastMessagePreview)) ?? ""
        createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct CodingToolCallSummary: Codable, Hashable, Sendable {
    public let name: String?
    public let status: String?
    public let argumentsPreview: String?
    public let outputPreview: String?
}

public struct CodingEvent: Codable, Hashable, Identifiable, Sendable {
    public let eventId: String
    public let chatId: String
    public let seq: Int
    public let type: String
    public let role: String
    public let text: String
    public let executedBy: String?
    public let toolCalls: [CodingToolCallSummary]?
    public let ts: String?

    public var id: String { eventId }

    public init(
        eventId: String,
        chatId: String,
        seq: Int,
        type: String = "message",
        role: String,
        text: String,
        executedBy: String? = nil,
        toolCalls: [CodingToolCallSummary]? = nil,
        ts: String? = nil
    ) {
        self.eventId = eventId
        self.chatId = chatId
        self.seq = seq
        self.type = type
        self.role = role
        self.text = text
        self.executedBy = executedBy
        self.toolCalls = toolCalls
        self.ts = ts
    }
}

public struct CodingSearchHit: Codable, Hashable, Identifiable, Sendable {
    public let eventId: String
    public let chatId: String
    public let projectId: String
    public let hostNodeId: String
    public let sourceKind: String
    public let archived: Bool
    public let ts: String?
    public let role: String
    public let snippet: String

    public var id: String { "\(chatId):\(eventId)" }

    public init(
        eventId: String,
        chatId: String,
        projectId: String = "",
        hostNodeId: String = "local",
        sourceKind: String = "paseo",
        archived: Bool = false,
        ts: String? = nil,
        role: String = "assistant",
        snippet: String = ""
    ) {
        self.eventId = eventId
        self.chatId = chatId
        self.projectId = projectId
        self.hostNodeId = hostNodeId
        self.sourceKind = sourceKind
        self.archived = archived
        self.ts = ts
        self.role = role
        self.snippet = snippet
    }
}

public struct CodingImportCounts: Codable, Hashable, Sendable {
    public let newChats: Int
    public let updatedChats: Int
    public let dedupedAliases: Int
    public let archived: Int?
    public let linkedLive: Int?
    public let verifiedResumable: Int?
    public let historyOnly: Int?
    public let eventsAppended: Int?

    public init(
        newChats: Int = 0,
        updatedChats: Int = 0,
        dedupedAliases: Int = 0,
        archived: Int? = nil,
        linkedLive: Int? = nil,
        verifiedResumable: Int? = nil,
        historyOnly: Int? = nil,
        eventsAppended: Int? = nil
    ) {
        self.newChats = newChats
        self.updatedChats = updatedChats
        self.dedupedAliases = dedupedAliases
        self.archived = archived
        self.linkedLive = linkedLive
        self.verifiedResumable = verifiedResumable
        self.historyOnly = historyOnly
        self.eventsAppended = eventsAppended
    }
}

public struct CodingImportPrivacy: Codable, Hashable, Sendable {
    public let skippedSecretFiles: [String]
    public let droppedFields: [String]
    public let redactedTokens: Int

    public init(skippedSecretFiles: [String] = [], droppedFields: [String] = [], redactedTokens: Int = 0) {
        self.skippedSecretFiles = skippedSecretFiles
        self.droppedFields = droppedFields
        self.redactedTokens = redactedTokens
    }
}

public struct CodingImportPreview: Codable, Hashable, Sendable {
    public let jobId: String
    public let hostNodeId: String
    public let counts: CodingImportCounts
    public let privacy: CodingImportPrivacy
    public let estimatedBytes: Int?
}

public struct CodingImportJob: Codable, Hashable, Identifiable, Sendable {
    public let jobId: String
    public let hostNodeId: String
    public let status: String
    public let counts: CodingImportCounts?
    public let privacy: CodingImportPrivacy?

    public var id: String { jobId }
}

// MARK: - API Response Envelopes

public struct CodingProjectsResponse: Codable, Sendable {
    public let projects: [CodingProject]
}

public struct CodingChatsResponse: Codable, Sendable {
    public let chats: [CodingChat]
}

public struct CodingChatDetailResponse: Codable, Sendable {
    public let chat: CodingChat
}

public struct CodingEventsResponse: Codable, Sendable {
    public let chatId: String
    public let events: [CodingEvent]
    public let hasMore: Bool
    public let oldestSeq: Int?
    public let newestSeq: Int?

    public init(
        chatId: String,
        events: [CodingEvent],
        hasMore: Bool,
        oldestSeq: Int? = nil,
        newestSeq: Int? = nil
    ) {
        self.chatId = chatId
        self.events = events
        self.hasMore = hasMore
        self.oldestSeq = oldestSeq
        self.newestSeq = newestSeq
    }

    private enum CodingKeys: String, CodingKey {
        case chatId, events, hasMore, oldestSeq, newestSeq
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        chatId = (try? c.decodeIfPresent(String.self, forKey: .chatId)) ?? ""
        events = (try? c.decodeIfPresent([CodingEvent].self, forKey: .events)) ?? []
        hasMore = (try? c.decodeIfPresent(Bool.self, forKey: .hasMore)) ?? false
        oldestSeq = try? c.decodeIfPresent(Int.self, forKey: .oldestSeq)
        newestSeq = try? c.decodeIfPresent(Int.self, forKey: .newestSeq)
    }
}

public struct CodingSearchResponse: Codable, Sendable {
    public let query: String
    public let hits: [CodingSearchHit]
}

public struct CodingImportPreviewResponse: Codable, Sendable {
    public let preview: CodingImportPreview
}

public struct CodingImportRunResponse: Codable, Sendable {
    public let job: CodingImportJob
}

public struct CodingVerifyResumableResponse: Codable, Sendable {
    public let chat: CodingChat
}

// MARK: - Live Controls (Slice 3: Queue Receipts, Approvals, Diff, Failover)

public struct CodingQueueReceipt: Codable, Hashable, Identifiable, Sendable {
    public let requestId: String
    public let chatId: String
    public let text: String
    public let senderDevice: String
    public let status: String
    public let revision: Int
    public let queuePosition: Int?
    public let heldBy: String?
    public let error: String?

    public var id: String { requestId }
}

public struct CodingApprovalCard: Codable, Hashable, Identifiable, Sendable {
    public let approvalId: String
    public let chatId: String
    public let sourceKind: String
    public let kind: String
    public let title: String
    public let command: String?
    public let filePath: String?
    public let options: [String]
    public let readOnlyExternal: Bool
    public let externalGuidance: String?
    public let status: String
    public let revision: Int

    public var id: String { approvalId }
}

public struct CodingDiffFile: Codable, Hashable, Identifiable, Sendable {
    public let path: String
    public let status: String
    public let additions: Int
    public let deletions: Int
    public let binary: Bool

    public var id: String { path }
}

public struct CodingWorktreeDiff: Codable, Hashable, Sendable {
    public let ok: Bool
    public let branch: String?
    public let files: [CodingDiffFile]
    public let fileCount: Int
    public let diff: String
    public let truncated: Bool
}

public struct CodingQueueResponse: Codable, Sendable {
    public let chatId: String
    public let items: [CodingQueueReceipt]
}

public struct CodingApprovalsResponse: Codable, Sendable {
    public let approvals: [CodingApprovalCard]
}

public struct CodingReplyResponse: Codable, Sendable {
    public let receipt: CodingQueueReceipt?
    public let deduped: Bool?
    public let status: String?
    public let detail: String?

    public init(
        receipt: CodingQueueReceipt? = nil,
        deduped: Bool? = nil,
        status: String? = nil,
        detail: String? = nil
    ) {
        self.receipt = receipt
        self.deduped = deduped
        self.status = status
        self.detail = detail
    }

    public var statusSummary: String {
        if let detail, !detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return detail
        }
        let raw = (receipt?.status ?? status ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch raw {
        case "sent", "delivered", "completed", "dispatched":
            return "Delivered to coding session."
        case "queued", "pending":
            return "Queued for coding session."
        case "running":
            return "Running in coding session."
        default:
            return deduped == true ? "Already queued." : "Sent to coding session."
        }
    }
}

// MARK: - Shared Pure Projection Helpers (Mac + iOS)

public enum CodingWorkspaceProjection {
    public static func filterChats(
        _ chats: [CodingChat],
        projectId: String? = nil,
        hostNodeId: String? = nil,
        includeArchived: Bool = false,
        stateFilter: CodingExecutionState? = nil
    ) -> [CodingChat] {
        chats.filter { chat in
            if !includeArchived && chat.isArchived { return false }
            if let projectId, chat.projectId != projectId { return false }
            if let hostNodeId, chat.hostNodeId != hostNodeId { return false }
            if let stateFilter, chat.executionState != stateFilter { return false }
            return true
        }
    }

    public static func previewSummaryLine(_ preview: CodingImportPreview) -> String {
        var parts = ["\(preview.counts.newChats) new"]
        if preview.counts.updatedChats > 0 { parts.append("\(preview.counts.updatedChats) updated") }
        if preview.counts.dedupedAliases > 0 { parts.append("\(preview.counts.dedupedAliases) deduped") }
        if preview.privacy.redactedTokens > 0 { parts.append("\(preview.privacy.redactedTokens) secrets redacted") }
        return parts.joined(separator: " · ")
    }
}
