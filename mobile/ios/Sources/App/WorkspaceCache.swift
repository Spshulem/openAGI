import CryptoKit
import Foundation

// Read-through cache for one pairing. A new server, node or credential cannot
// read another workspace's lists. Today has its separate widget snapshot.
struct WorkspaceSnapshot: Codable, Sendable, Equatable {
    var tasks: [String: [TaskRecord]] = [:]
    var tasksFetchedAt: [String: Date] = [:]
    var pendingActions: [PendingAction]?
    var clarifications: [Clarification]?
    var inboxFetchedAt: Date?
    var fleetState: FleetState?
    var fleetHierarchy: FleetHierarchyResponse?
    var fleetPortfolio: FleetPortfolio?
    var fleetRequests: FleetOwnerRequestsSnapshot?
    var fleetFetchedAt: Date?

    init(
        tasks: [String: [TaskRecord]] = [:],
        tasksFetchedAt: [String: Date] = [:],
        pendingActions: [PendingAction]? = nil,
        clarifications: [Clarification]? = nil,
        inboxFetchedAt: Date? = nil,
        fleetState: FleetState? = nil,
        fleetHierarchy: FleetHierarchyResponse? = nil,
        fleetPortfolio: FleetPortfolio? = nil,
        fleetRequests: FleetOwnerRequestsSnapshot? = nil,
        fleetFetchedAt: Date? = nil
    ) {
        self.tasks = tasks
        self.tasksFetchedAt = tasksFetchedAt
        self.pendingActions = pendingActions
        self.clarifications = clarifications
        self.inboxFetchedAt = inboxFetchedAt
        self.fleetState = fleetState
        self.fleetHierarchy = fleetHierarchy
        self.fleetPortfolio = fleetPortfolio
        self.fleetRequests = fleetRequests
        self.fleetFetchedAt = fleetFetchedAt
    }

    private enum CodingKeys: String, CodingKey {
        case tasks, tasksFetchedAt, pendingActions, clarifications, inboxFetchedAt
        case fleetState, fleetHierarchy, fleetPortfolio, fleetRequests, fleetFetchedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tasks = try c.decodeIfPresent([String: [TaskRecord]].self, forKey: .tasks) ?? [:]
        tasksFetchedAt = try c.decodeIfPresent([String: Date].self, forKey: .tasksFetchedAt) ?? [:]
        pendingActions = try c.decodeIfPresent([PendingAction].self, forKey: .pendingActions)
        clarifications = try c.decodeIfPresent([Clarification].self, forKey: .clarifications)
        inboxFetchedAt = try c.decodeIfPresent(Date.self, forKey: .inboxFetchedAt)
        fleetState = try c.decodeIfPresent(FleetState.self, forKey: .fleetState)
        fleetHierarchy = try c.decodeIfPresent(FleetHierarchyResponse.self, forKey: .fleetHierarchy)
        fleetPortfolio = try c.decodeIfPresent(FleetPortfolio.self, forKey: .fleetPortfolio)
        fleetRequests = try c.decodeIfPresent(FleetOwnerRequestsSnapshot.self, forKey: .fleetRequests)
        fleetFetchedAt = try c.decodeIfPresent(Date.self, forKey: .fleetFetchedAt)
    }
}

struct WorkspaceCache: Sendable {
    private let file: URL

    init(credentials: Credentials, directory: URL) {
        let identity = "\(credentials.server.absoluteString)\n\(credentials.nodeID)\n\(credentials.token)"
        let key = SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
        file = directory.appending(path: "workspace-\(key).json")
    }

    func load() -> WorkspaceSnapshot {
        guard let data = try? Data(contentsOf: file),
              let snapshot = try? JSONDecoder().decode(WorkspaceSnapshot.self, from: data) else {
            return WorkspaceSnapshot()
        }
        return snapshot
    }

    func save(_ snapshot: WorkspaceSnapshot) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        // This is a private cache format, not the daemon's wire format.
        // Numeric dates preserve fractional seconds without expensive ISO
        // formatter creation for every cached task during app startup.
        try JSONEncoder().encode(snapshot).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private var recentFile: URL { file.deletingPathExtension().appendingPathExtension("recents.json") }

    struct RecentChat: Codable {
        var key: String
        var conversation: FleetConversation?
    }

    func loadRecents() -> [RecentChat] {
        guard let data = try? Data(contentsOf: recentFile) else { return [] }
        return (try? JSONDecoder().decode([RecentChat].self, from: data)) ?? []
    }

    func saveRecents(_ chats: [RecentChat]) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(chats).write(to: recentFile, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    func delete() {
        try? FileManager.default.removeItem(at: recentFile)
        try? FileManager.default.removeItem(at: file)
    }
}
