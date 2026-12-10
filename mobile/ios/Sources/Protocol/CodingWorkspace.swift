import Foundation

// MARK: - Paseo Native Takeover & Migration Audit DTOs

public struct PaseoTakeoverSchedulesSummary: Codable, Hashable, Sendable {
    public let found: Int
    public let imported: Int
    public let skipped: Int

    public init(found: Int = 0, imported: Int = 0, skipped: Int = 0) {
        self.found = found
        self.imported = imported
        self.skipped = skipped
    }

    private enum CodingKeys: String, CodingKey {
        case found, imported, skipped
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        found = (try? c.decodeIfPresent(Int.self, forKey: .found)) ?? 0
        imported = (try? c.decodeIfPresent(Int.self, forKey: .imported)) ?? 0
        skipped = (try? c.decodeIfPresent(Int.self, forKey: .skipped)) ?? 0
    }
}

public struct PaseoTakeoverResponse: Codable, Hashable, Sendable {
    public let ok: Bool
    public let hostNodeId: String?
    public let directRunnerEnabled: Bool?
    public let promoted: Int
    public let alreadyDirect: Int
    public let skipped: Int
    public let skippedReasons: [String: Int]?
    public let queuesMigrated: Int?
    public let schedules: PaseoTakeoverSchedulesSummary?
    public let suppressedPaseoRefs: Int?
    public let promotedChatIds: [String]?

    public init(
        ok: Bool = false,
        hostNodeId: String? = nil,
        directRunnerEnabled: Bool? = nil,
        promoted: Int = 0,
        alreadyDirect: Int = 0,
        skipped: Int = 0,
        skippedReasons: [String: Int]? = nil,
        queuesMigrated: Int? = nil,
        schedules: PaseoTakeoverSchedulesSummary? = nil,
        suppressedPaseoRefs: Int? = nil,
        promotedChatIds: [String]? = nil
    ) {
        self.ok = ok
        self.hostNodeId = hostNodeId
        self.directRunnerEnabled = directRunnerEnabled
        self.promoted = promoted
        self.alreadyDirect = alreadyDirect
        self.skipped = skipped
        self.skippedReasons = skippedReasons
        self.queuesMigrated = queuesMigrated
        self.schedules = schedules
        self.suppressedPaseoRefs = suppressedPaseoRefs
        self.promotedChatIds = promotedChatIds
    }

    private enum CodingKeys: String, CodingKey {
        case ok, hostNodeId, directRunnerEnabled, promoted, alreadyDirect, skipped
        case skippedReasons, queuesMigrated, schedules, suppressedPaseoRefs, promotedChatIds
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        hostNodeId = try? c.decodeIfPresent(String.self, forKey: .hostNodeId)
        directRunnerEnabled = try? c.decodeIfPresent(Bool.self, forKey: .directRunnerEnabled)
        promoted = (try? c.decodeIfPresent(Int.self, forKey: .promoted)) ?? 0
        alreadyDirect = (try? c.decodeIfPresent(Int.self, forKey: .alreadyDirect)) ?? 0
        skipped = (try? c.decodeIfPresent(Int.self, forKey: .skipped)) ?? 0
        skippedReasons = try? c.decodeIfPresent([String: Int].self, forKey: .skippedReasons)
        queuesMigrated = try? c.decodeIfPresent(Int.self, forKey: .queuesMigrated)
        schedules = try? c.decodeIfPresent(PaseoTakeoverSchedulesSummary.self, forKey: .schedules)
        suppressedPaseoRefs = try? c.decodeIfPresent(Int.self, forKey: .suppressedPaseoRefs)
        promotedChatIds = try? c.decodeIfPresent([String].self, forKey: .promotedChatIds)
    }

    public var summaryLine: String {
        var parts: [String] = ["\(promoted) promoted"]
        if alreadyDirect > 0 { parts.append("\(alreadyDirect) already direct") }
        if skipped > 0 { parts.append("\(skipped) skipped") }
        if let imported = schedules?.imported, imported > 0 {
            parts.append("\(imported) schedules imported")
        }
        if let suppressed = suppressedPaseoRefs, suppressed > 0 {
            parts.append("\(suppressed) duplicates suppressed")
        }
        return parts.joined(separator: " · ")
    }
}

public struct PaseoMigrationAudit: Codable, Hashable, Sendable {
    public struct PaseoSummary: Codable, Hashable, Sendable {
        public let available: Bool
        public let totalAgents: Int
        public let activeAgents: Int
        public let runningAgents: Int
        public let archivedAgents: Int
        public let byProvider: [String: Int]?
        public let schedulesCount: Int?

        public init(
            available: Bool = false,
            totalAgents: Int = 0,
            activeAgents: Int = 0,
            runningAgents: Int = 0,
            archivedAgents: Int = 0,
            byProvider: [String: Int]? = nil,
            schedulesCount: Int? = nil
        ) {
            self.available = available
            self.totalAgents = totalAgents
            self.activeAgents = activeAgents
            self.runningAgents = runningAgents
            self.archivedAgents = archivedAgents
            self.byProvider = byProvider
            self.schedulesCount = schedulesCount
        }

        private enum CodingKeys: String, CodingKey {
            case available, totalAgents, activeAgents, runningAgents, archivedAgents, byProvider, schedulesCount
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            available = (try? c.decodeIfPresent(Bool.self, forKey: .available)) ?? false
            totalAgents = (try? c.decodeIfPresent(Int.self, forKey: .totalAgents)) ?? 0
            activeAgents = (try? c.decodeIfPresent(Int.self, forKey: .activeAgents)) ?? 0
            runningAgents = (try? c.decodeIfPresent(Int.self, forKey: .runningAgents)) ?? 0
            archivedAgents = (try? c.decodeIfPresent(Int.self, forKey: .archivedAgents)) ?? 0
            byProvider = try? c.decodeIfPresent([String: Int].self, forKey: .byProvider)
            schedulesCount = try? c.decodeIfPresent(Int.self, forKey: .schedulesCount)
        }
    }

    public struct OpenAGISummary: Codable, Hashable, Sendable {
        public let totalChats: Int
        public let importedFromPaseo: Int
        public let chatsWithMessages: Int
        public let totalEvents: Int
        public let directOwned: Int
        public let linkedLive: Int
        public let historyOnly: Int
        public let byProvider: [String: Int]?
        public let schedulesImported: Int?
        public let directRunnerAllowedNodes: [String]?

        public init(
            totalChats: Int = 0,
            importedFromPaseo: Int = 0,
            chatsWithMessages: Int = 0,
            totalEvents: Int = 0,
            directOwned: Int = 0,
            linkedLive: Int = 0,
            historyOnly: Int = 0,
            byProvider: [String: Int]? = nil,
            schedulesImported: Int? = nil,
            directRunnerAllowedNodes: [String]? = nil
        ) {
            self.totalChats = totalChats
            self.importedFromPaseo = importedFromPaseo
            self.chatsWithMessages = chatsWithMessages
            self.totalEvents = totalEvents
            self.directOwned = directOwned
            self.linkedLive = linkedLive
            self.historyOnly = historyOnly
            self.byProvider = byProvider
            self.schedulesImported = schedulesImported
            self.directRunnerAllowedNodes = directRunnerAllowedNodes
        }

        private enum CodingKeys: String, CodingKey {
            case totalChats, importedFromPaseo, chatsWithMessages, totalEvents
            case directOwned, linkedLive, historyOnly, byProvider
            case schedulesImported, directRunnerAllowedNodes
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            totalChats = (try? c.decodeIfPresent(Int.self, forKey: .totalChats)) ?? 0
            importedFromPaseo = (try? c.decodeIfPresent(Int.self, forKey: .importedFromPaseo)) ?? 0
            chatsWithMessages = (try? c.decodeIfPresent(Int.self, forKey: .chatsWithMessages)) ?? 0
            totalEvents = (try? c.decodeIfPresent(Int.self, forKey: .totalEvents)) ?? 0
            directOwned = (try? c.decodeIfPresent(Int.self, forKey: .directOwned)) ?? 0
            linkedLive = (try? c.decodeIfPresent(Int.self, forKey: .linkedLive)) ?? 0
            historyOnly = (try? c.decodeIfPresent(Int.self, forKey: .historyOnly)) ?? 0
            byProvider = try? c.decodeIfPresent([String: Int].self, forKey: .byProvider)
            schedulesImported = try? c.decodeIfPresent(Int.self, forKey: .schedulesImported)
            directRunnerAllowedNodes = try? c.decodeIfPresent([String].self, forKey: .directRunnerAllowedNodes)
        }
    }

    public struct DeduplicationSummary: Codable, Hashable, Sendable {
        public let suppressedPaseoRefs: Int
        public let activeNativeFleetThreads: Int

        public init(suppressedPaseoRefs: Int = 0, activeNativeFleetThreads: Int = 0) {
            self.suppressedPaseoRefs = suppressedPaseoRefs
            self.activeNativeFleetThreads = activeNativeFleetThreads
        }

        private enum CodingKeys: String, CodingKey {
            case suppressedPaseoRefs, activeNativeFleetThreads
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            suppressedPaseoRefs = (try? c.decodeIfPresent(Int.self, forKey: .suppressedPaseoRefs)) ?? 0
            activeNativeFleetThreads = (try? c.decodeIfPresent(Int.self, forKey: .activeNativeFleetThreads)) ?? 0
        }
    }

    public struct UntransferredItem: Codable, Hashable, Identifiable, Sendable {
        public let externalId: String?
        public let title: String?
        public let provider: String?
        public let reason: String?

        public var id: String {
            [externalId, title, provider, reason]
                .compactMap { $0 }
                .joined(separator: "|")
        }

        public init(
            externalId: String? = nil,
            title: String? = nil,
            provider: String? = nil,
            reason: String? = nil
        ) {
            self.externalId = externalId
            self.title = title
            self.provider = provider
            self.reason = reason
        }

        private enum CodingKeys: String, CodingKey {
            case externalId, title, provider, reason
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            externalId = try? c.decodeIfPresent(String.self, forKey: .externalId)
            title = try? c.decodeIfPresent(String.self, forKey: .title)
            provider = try? c.decodeIfPresent(String.self, forKey: .provider)
            reason = try? c.decodeIfPresent(String.self, forKey: .reason)
        }
    }

    public let ok: Bool
    public let generatedAt: String?
    public let paseo: PaseoSummary?
    public let openagi: OpenAGISummary?
    public let deduplication: DeduplicationSummary?
    public let untransferredSample: [UntransferredItem]?

    public init(
        ok: Bool = false,
        generatedAt: String? = nil,
        paseo: PaseoSummary? = nil,
        openagi: OpenAGISummary? = nil,
        deduplication: DeduplicationSummary? = nil,
        untransferredSample: [UntransferredItem]? = nil
    ) {
        self.ok = ok
        self.generatedAt = generatedAt
        self.paseo = paseo
        self.openagi = openagi
        self.deduplication = deduplication
        self.untransferredSample = untransferredSample
    }

    private enum CodingKeys: String, CodingKey {
        case ok, generatedAt, paseo, openagi, deduplication, untransferredSample
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        generatedAt = try? c.decodeIfPresent(String.self, forKey: .generatedAt)
        paseo = try? c.decodeIfPresent(PaseoSummary.self, forKey: .paseo)
        openagi = try? c.decodeIfPresent(OpenAGISummary.self, forKey: .openagi)
        deduplication = try? c.decodeIfPresent(DeduplicationSummary.self, forKey: .deduplication)
        untransferredSample = try? c.decodeIfPresent([UntransferredItem].self, forKey: .untransferredSample)
    }
}
